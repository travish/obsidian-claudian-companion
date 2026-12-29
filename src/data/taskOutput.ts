import { promises as fsp } from "fs";
import { StringDecoder } from "string_decoder";
import type { BackgroundTask } from "./types";

/** How much of an existing output file to read the first time. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;
/** Lines kept (and shown) from the end of the output. */
export const OUTPUT_LINES = 200;

/**
 * Whether `path` can be the output file of the task `id`: `<folder>/tasks/<id>.output` on a local
 * drive. The path comes from a transcript, which could name any file. A network path is refused
 * too: on Windows, just looking at one contacts its server.
 */
export function isTaskOutputPath(path: string, id: string): boolean {
	const local = /^([A-Za-z]:[\\/]|\/)(?![\\/])/.test(path);
	const climbs = path.split(/[\\/]/).includes("..");
	return local && !climbs && /[\\/]tasks[\\/]([\w-]+)\.output$/.exec(path)?.[1] === id;
}

/** Follows a task's output, or reads nothing and says so if its path isn't one Claude Code would use. */
export function taskOutputTail(task: Pick<BackgroundTask, "id" | "outputPath">): OutputTail {
	const tail = new OutputTail(task.outputPath);
	if (!isTaskOutputPath(task.outputPath, task.id)) tail.refuse("not a background command's output file");
	return tail;
}

/**
 * Follows a background command's output file, keeping only its last lines. Read-only: the file
 * is only ever opened for reading. Reads only bytes added since the last read; a file that
 * shrinks is read again from its end. Errors never throw: the output path is internal to
 * Claude Code, so a missing or unreadable file just leaves the text as it was.
 */
export class OutputTail {
	/** The last `maxLines` lines, without terminal colour codes; `\r`-overwritten text resolved. */
	text = "";
	/** Bumped whenever `text` changes. */
	version = 0;
	/** File modification time at the last successful read (0 until then). */
	mtimeMs = 0;
	/** Set when the last read failed for a reason other than the file being missing. */
	error?: string;
	/** True once a read has been attempted, whatever its outcome. */
	attempted = false;

	private offset = -1;
	private size = -1;
	private raw = "";
	private decoder = new StringDecoder("utf8");
	private reading?: Promise<boolean>;
	private refused = false;

	constructor(
		public readonly path: string,
		private readonly maxLines = OUTPUT_LINES,
		private readonly firstBytes = OUTPUT_TAIL_BYTES,
	) {}

	/** Never read the file; `error` says why. */
	refuse(error: string) {
		this.refused = true;
		this.attempted = true;
		this.error = error;
	}

	/**
	 * Read anything new. Resolves to whether `text` changed. Concurrent calls share one read, except
	 * with `fresh`, which reads again after any read in progress (that one may have taken the file
	 * size before the last output was written).
	 */
	read(fresh = false): Promise<boolean> {
		if (this.refused) return Promise.resolve(false);
		if (this.reading && !fresh) return this.reading;
		const before = this.reading ?? Promise.resolve(false);
		const p: Promise<boolean> = before.catch(() => false).then(async (earlier) => (await this.readOnce()) || earlier);
		this.reading = p;
		void p.finally(() => {
			if (this.reading === p) this.reading = undefined;
		});
		return p;
	}

	private async readOnce(): Promise<boolean> {
		let fh;
		this.attempted = true;
		try {
			const st = await fsp.stat(this.path);
			if (!st.isFile()) {
				this.error = "not a file";
				return false;
			}
			this.error = undefined;
			if (st.size === this.size && st.mtimeMs === this.mtimeMs) return false;
			let skipFirstLine = false;
			let reset = false;
			// First read, a file that shrank, or more unread output than we'd keep anyway (e.g. after
			// the screen showed something else for a while): start again from the bounded tail.
			if (this.offset < 0 || st.size < this.offset || st.size - this.offset > this.firstBytes) {
				reset = true;
				this.offset = Math.max(0, st.size - this.firstBytes);
				skipFirstLine = this.offset > 0;
				this.raw = "";
				this.decoder = new StringDecoder("utf8");
			}
			let chunk = "";
			if (st.size > this.offset) {
				fh = await fsp.open(this.path, "r");
				const buf = Buffer.alloc(st.size - this.offset);
				const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
				this.offset += bytesRead;
				// StringDecoder holds back a multi-byte character split across reads.
				chunk = this.decoder.write(buf.subarray(0, bytesRead));
			}
			this.size = st.size;
			this.mtimeMs = st.mtimeMs;
			if (skipFirstLine) {
				// Drop the partial text before the first line break or redraw: a progress bar may redraw
				// with "\r" for longer than the window without any "\n". "\r\n" is a single boundary.
				const cut = chunk.search(/[\r\n]/);
				if (cut < 0) chunk = "";
				else chunk = chunk.slice(cut + (chunk.startsWith("\r\n", cut) ? 2 : 1));
			}
			// A reset (e.g. truncated to empty) must update the text even without new output.
			if (!chunk && !reset && this.version > 0) return false;
			// Keep the buffer bounded: whole lines, redraws compacted, and a cap for one huge line.
			this.raw = compactRedraws(keepLastLines(this.raw + chunk, this.maxLines));
			if (this.raw.length > MAX_RAW_CHARS) this.raw = this.raw.slice(-MAX_RAW_CHARS);
			const text = cleanOutput(this.raw, this.maxLines);
			if (text === this.text && this.version > 0) return false;
			this.text = text;
			this.version++;
			return true;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT" && code !== "ENOTDIR") this.error = (e as Error)?.message ?? String(e);
			return false;
		} finally {
			await fh?.close().catch(() => undefined);
		}
	}
}

/** Upper bound on retained raw text, for output with no line breaks at all. */
const MAX_RAW_CHARS = 256 * 1024;

/**
 * Drop progress-bar redraws that have been overwritten: within each line, keep only the text
 * after the last `\r` that has something after it. A line still ending in `\r` keeps it, so the
 * next redraw (or a `\n` making `\r\n`) continues correctly. Escape sequences never contain
 * `\r`, so a sequence split across reads is left intact.
 */
export function compactRedraws(raw: string): string {
	if (!raw.includes("\r")) return raw;
	return raw
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const endsCR = line.endsWith("\r");
			const parts = line.split("\r").filter((p) => p !== "");
			const last = parts[parts.length - 1] ?? "";
			return endsCR ? last + "\r" : last;
		})
		.join("\n");
}

/** Keep the last `n` lines of raw text (a trailing partial line counts as one). */
function keepLastLines(text: string, n: number): string {
	let idx = text.length;
	for (let i = 0; i <= n; i++) {
		idx = text.lastIndexOf("\n", idx - 1);
		if (idx < 0) return text;
	}
	return text.slice(idx + 1);
}

// Colour and cursor codes (CSI sequences) and OSC titles.
// eslint-disable-next-line no-control-regex -- terminal escape codes start with control characters
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** Drop terminal colour and cursor codes. */
export function stripAnsi(s: string): string {
	return s.replace(ANSI, "");
}

/**
 * Make terminal output readable: drop colour codes, and for progress bars that redraw a line with
 * `\r`, keep only the last version of each line.
 */
export function cleanOutput(raw: string, maxLines = OUTPUT_LINES): string {
	const lines = raw
		.replace(ANSI, "")
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => {
			const parts = l.split("\r");
			// "50%\r100%\r" ends with an empty part: show the last non-empty version.
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i]) return parts[i];
			return "";
		});
	if (lines.length && lines[lines.length - 1] === "") lines.pop();
	return lines.slice(-maxLines).join("\n");
}
