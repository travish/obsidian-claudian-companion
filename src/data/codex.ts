/**
 * Codex sessions (OpenAI's Codex, which Claudian can run too), shown like Claude Code sessions.
 *
 * Codex writes one "rollout" file per thread: `<home>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`,
 * compressed later to `….jsonl.zst` once nobody uses the thread. The first line (`session_meta`)
 * says where the thread ran (`cwd`) and whether another thread started it (a sub-agent).
 *
 * Rather than a second model, each Codex record is translated into the records a Claude Code
 * transcript would hold (`user` / `assistant` with `tool_use` and `tool_result` blocks), so the
 * board, the call, replay and recaps work on Codex sessions unchanged. Two generations of the
 * format are read: the current one writes an `item_completed` event for everything that happened;
 * the earlier one wrote messages as `user_message` / `agent_message` events and tool calls as raw
 * `function_call` records. Once an item is seen, the raw calls are left alone (they'd repeat it).
 * Format notes follow Agent Standup's reader (MIT), see the README's credits.
 */
import { createReadStream, promises as fsp, statSync } from "fs";
import { StringDecoder } from "string_decoder";
import { homedir } from "os";
import { join, posix, win32 } from "path";
import { fileURLToPath } from "url";
import { promisify } from "util";
import * as zlib from "zlib";
import { WINDOWS_PATH, isMissing } from "./paths";
import { JsonlTail, SubagentMeta } from "./transcript";
import { CodexThread } from "./types";

import { Rec, asText, errorText, finite, parseJson, rec, scalar } from "./json";

/** Agent ids of Codex sub-agent threads: the prefix and the thread id. */
export const CODEX_AGENT_PREFIX = "codex-";

/** Codex's folder: the setting, else `$CODEX_HOME`, else `~/.codex`. */
export function resolveCodexHome(setting: string): string {
	const s = setting.trim();
	if (s) return s.startsWith("~") ? join(homedir(), s.slice(1)) : s;
	return process.env.CODEX_HOME || join(homedir(), ".codex");
}

/** Whether Codex's folder exists (which turns Codex sessions on by default). */
export function codexFolderExists(setting: string): boolean {
	try {
		return statSync(resolveCodexHome(setting)).isDirectory();
	} catch {
		return false;
	}
}

/**
 * A thread whose content can't be read: a corrupt or unfinished archive, or one larger than allowed.
 * It is bad data confined to that thread (skipped until its file changes), unlike a filesystem error,
 * which fails the poll so the board can tell a failed read from an empty one.
 */
export class CodexDataError extends Error {}

/** A thread larger than allowed once decompressed. */
export class CodexTooLarge extends CodexDataError {}

/** The most a compressed thread may hold, decompressed. */
export const ZST_MAX_BYTES = 512 * 1024 * 1024;

/** An error from the filesystem (rather than from decoding what was read). */
function isFsError(e: unknown): e is NodeJS.ErrnoException {
	return typeof (e as NodeJS.ErrnoException)?.syscall === "string" || isMissing(e);
}

const ROLLOUT = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/i;

export interface RolloutFile {
	/** Thread id, lowercased. */
	id: string;
	path: string;
	mtimeMs: number;
	size: number;
	/** Compressed (`.jsonl.zst`): read whole, when this Node has zstd. */
	zst: boolean;
}

/** zlib's zstd functions: missing from the Node of older Obsidian versions (before 22.15 / 23.8). */
const zstd: Partial<Pick<typeof zlib, "zstdDecompress" | "createZstdDecompress">> = zlib;

/** Whether this Node can read compressed threads (22.15 / 23.8 and later). */
export function zstdAvailable(): boolean {
	return typeof zstd.zstdDecompress === "function" && typeof zstd.createZstdDecompress === "function";
}

/** A zstd decompression stream. Only called once `zstdAvailable()` said so. */
function zstdStream(): zlib.ZstdDecompress {
	if (!zstd.createZstdDecompress) throw new CodexDataError("this version of Obsidian can't read compressed threads");
	return zstd.createZstdDecompress();
}

/** One file per thread: when a thread exists in both forms (being compressed, or opened again), the plain file is the live one. */
function onePerThread(files: Iterable<RolloutFile>): RolloutFile[] {
	const byId = new Map<string, RolloutFile>();
	for (const f of files) {
		const was = byId.get(f.id);
		if (!was || (was.zst && !f.zst)) byId.set(f.id, f);
	}
	return [...byId.values()];
}

/**
 * Rollout files under `<home>/sessions`. `wanted` picks the folders to list (all by default) and
 * `known` gives stats to reuse rather than stat again. A missing folder is empty; other errors are
 * thrown, so the store can tell a failed scan from an empty one.
 */
async function walkRollouts(
	home: string,
	wanted: (parts: string[]) => boolean = () => true,
	reuse: (path: string) => RolloutFile | undefined = () => undefined,
): Promise<RolloutFile[]> {
	const out: RolloutFile[] = [];
	const zstd = zstdAvailable();
	const walk = async (dir: string, parts: string[]) => {
		let entries;
		try {
			entries = await fsp.readdir(dir, { withFileTypes: true });
		} catch (e) {
			if (isMissing(e)) return;
			throw e;
		}
		for (const e of entries) {
			const path = join(dir, e.name);
			if (e.isDirectory()) {
				if (parts.length < 4 && wanted([...parts, e.name])) await walk(path, [...parts, e.name]);
				continue;
			}
			const m = ROLLOUT.exec(e.name);
			if (!m || (m[2] && !zstd)) continue;
			const known = reuse(path);
			if (known) {
				out.push(known);
				continue;
			}
			try {
				const st = await fsp.stat(path);
				out.push({ id: m[1].toLowerCase(), path, mtimeMs: st.mtimeMs, size: st.size, zst: !!m[2] });
			} catch (err) {
				if (!isMissing(err)) throw err; // gone since the listing (compressed meanwhile): skip
			}
		}
	};
	await walk(join(home, "sessions"), []);
	return out;
}

/** Every rollout file under `<home>/sessions`, one per thread. */
export async function listRollouts(home: string): Promise<RolloutFile[]> {
	return onePerThread(await walkRollouts(home));
}

/** How often every rollout file is looked at again, to notice an old thread that was resumed. */
export const FULL_SCAN_MS = 60_000;

/**
 * The rollout files, kept between polls so a long history isn't walked and stat'ed every poll.
 * A full walk runs every `FULL_SCAN_MS`; in between, only the day folders that can hold recent
 * threads are listed and only files active within the look-back window are stat'ed again. An old
 * thread resumed in its old folder is noticed at the next full walk.
 */
export class RolloutIndex {
	private files = new Map<string, RolloutFile>();
	private home = "";
	private lastFull = 0;

	async list(home: string, cutoff: number, now = Date.now()): Promise<RolloutFile[]> {
		if (home !== this.home || now - this.lastFull >= FULL_SCAN_MS) {
			const all = await walkRollouts(home);
			this.files = new Map(all.map((f) => [f.path, f]));
			this.home = home;
			this.lastFull = now;
			return onePerThread(all);
		}
		// Day folders that may hold threads active since the cutoff: a thread's folder is the day it started,
		// so only folders from the cutoff on hold new threads. (A day of slack covers time zones.)
		const from = new Date(cutoff - 86_400_000);
		const key = (y: number, m = 12, d = 31) => y * 10_000 + m * 100 + d;
		const fromKey = key(from.getFullYear(), from.getMonth() + 1, from.getDate());
		const wanted = (parts: string[]) => {
			const n = parts.map(Number);
			if (n.some((x) => !Number.isInteger(x))) return true;
			return key(n[0], n[1] ?? 12, n[2] ?? 31) >= fromKey;
		};
		const listed = await walkRollouts(home, wanted, (path) => {
			// Files that were quiet before the cutoff keep their stat until the next full walk.
			const f = this.files.get(path);
			return f && f.mtimeMs < cutoff ? f : undefined;
		});
		const seen = new Set(listed.map((f) => f.path));
		for (const [path, f] of this.files) {
			if (seen.has(path)) continue;
			if (!wanted(folderParts(home, path))) {
				// In a folder not listed this time: re-stat it only if it was recently active.
				if (f.mtimeMs < cutoff) {
					listed.push(f);
					continue;
				}
				try {
					const st = await fsp.stat(path);
					listed.push({ ...f, mtimeMs: st.mtimeMs, size: st.size });
				} catch (e) {
					if (!isMissing(e)) throw e;
					// Compressed (or opened again) since: the same thread in its other form, in the same folder.
					const other = await otherForm(f);
					if (other) listed.push(other);
				}
			}
		}
		this.files = new Map(listed.map((f) => [f.path, f]));
		return onePerThread(listed);
	}
}

/** A thread's file in its other form (`.jsonl` ↔ `.jsonl.zst`), if it exists now. */
async function otherForm(f: RolloutFile): Promise<RolloutFile | undefined> {
	if (!f.zst && !zstdAvailable()) return undefined;
	const path = f.zst ? f.path.replace(/\.zst$/i, "") : f.path + ".zst";
	try {
		const st = await fsp.stat(path);
		return { id: f.id, path, mtimeMs: st.mtimeMs, size: st.size, zst: !f.zst };
	} catch (e) {
		if (isMissing(e)) return undefined;
		throw e;
	}
}

/** The folders between `<home>/sessions` and a rollout file (year, month, day). */
function folderParts(home: string, path: string): string[] {
	const rel = path.slice(join(home, "sessions").length).split(/[\\/]/).filter(Boolean);
	return rel.slice(0, -1);
}

/** What a thread's first line says about it. */
export interface CodexHead {
	cwd?: string;
	/** The thread that started this one, for a sub-agent. */
	parentId?: string;
	/** Started by another thread (a sub-agent, or a review Codex ran itself): not a session of its own. */
	child: boolean;
	/** When the thread started. */
	started?: number;
	/** When a sub-agent was started: a forked thread may carry its parent's history before that. */
	born?: number;
	/**
	 * A forked sub-agent: the line (counted from 0, the `session_meta` line) where its own part starts,
	 * after the copy of its parent's history. Codex stamps the copy with the time of the fork, so
	 * `born` is set from this line's time (see `forkStart`), not from the thread's start.
	 */
	ownFromLine?: number;
	nickname?: string;
	/** The client that started the thread (`claudian`, `Codex Desktop`, `codex_cli_rs`...). */
	originator?: string;
	role?: string;
	task?: string;
}

/** Parse a thread's first line, or undefined if it isn't a `session_meta` record (yet). */
export function parseHead(line: string): CodexHead | undefined {
	let r: Rec | undefined;
	try {
		r = rec(parseJson(line));
	} catch {
		return undefined;
	}
	const p = r?.type === "session_meta" ? rec(r.payload) : undefined;
	if (!r || !p) return undefined;
	const sub: unknown = rec(p.source)?.subagent;
	const spawn = rec(rec(sub)?.thread_spawn);
	const head: CodexHead = { cwd: asText(p.cwd), child: !!p.parent_thread_id || !!sub };
	const started = Date.parse(asText(p.timestamp ?? r.timestamp) ?? "");
	if (Number.isFinite(started)) head.started = started;
	const originator = str(p.originator);
	if (originator) head.originator = originator;
	if (spawn) {
		const parent = (asText(spawn.parent_thread_id) || asText(p.parent_thread_id) || "").toLowerCase();
		if (parent) head.parentId = parent;
		if (head.started !== undefined) head.born = head.started;
		head.nickname = str(p.agent_nickname ?? spawn.agent_nickname);
		head.role = str(p.agent_role ?? spawn.agent_role);
		head.task = str((asText(spawn.agent_path) ?? "").split("/").pop());
		const own = Number(p.subagent_history_start_ordinal);
		if (Number.isInteger(own) && own > 0) head.ownFromLine = own;
	}
	return head;
}

/**
 * When a forked sub-agent's own part starts: the time of line `line` of its file (see
 * `CodexHead.ownFromLine`). Undefined when the file doesn't have that line yet; NaN when it has no time.
 */
export async function forkStart(path: string, zst: boolean, line: number): Promise<number | undefined> {
	let found: string | undefined;
	if (zst) {
		let n = 0;
		await streamZstLines(path, (l) => {
			if (n++ === line) found = l;
		});
	} else {
		const fh = await fsp.open(path, "r");
		try {
			const decoder = new StringDecoder("utf8");
			let n = 0;
			let rest = "";
			const buf = Buffer.alloc(256 * 1024);
			for (let pos = 0; found === undefined; ) {
				const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
				if (!bytesRead) break;
				pos += bytesRead;
				const parts = (rest + decoder.write(buf.subarray(0, bytesRead))).split("\n");
				rest = parts.pop()!;
				for (const l of parts) if (n++ === line) {
					found = l;
					break;
				}
			}
		} finally {
			await fh.close();
		}
	}
	if (found === undefined) return undefined;
	try {
		return Date.parse(asText(rec(parseJson(found))?.timestamp) ?? "");
	} catch {
		return NaN;
	}
}

/** An output saying only that a call was accepted (`{"accepted":true}`), not what came of it. */
function isAccepted(output: unknown): boolean {
	if (typeof output !== "string" || !output.trimStart().startsWith("{")) return false;
	try {
		const j = rec(parseJson(output));
		return j?.accepted === true && Object.keys(j).length === 1;
	} catch {
		return false;
	}
}

/** The first line of a file, up to `max` bytes ("" when it isn't whole yet). */
export async function readFirstLine(path: string, max = 1024 * 1024): Promise<string> {
	const fh = await fsp.open(path, "r");
	try {
		const parts: Buffer[] = [];
		for (let pos = 0; pos < max; ) {
			const buf = Buffer.alloc(64 * 1024);
			const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
			if (!bytesRead) break;
			const chunk = buf.subarray(0, bytesRead);
			const nl = chunk.indexOf(10);
			if (nl >= 0) {
				parts.push(chunk.subarray(0, nl));
				return Buffer.concat(parts).toString("utf8");
			}
			parts.push(chunk);
			pos += bytesRead;
		}
		return "";
	} finally {
		await fh.close();
	}
}

/**
 * The first line of a compressed thread, decompressing only as far as it goes (at most `max`
 * bytes). Decoding errors are a `CodexDataError`; filesystem errors are thrown as they are.
 */
export function readZstFirstLine(path: string, max = 1024 * 1024): Promise<string> {
	return new Promise((resolve, reject) => {
		const input = createReadStream(path);
		const unzst = zstdStream();
		const parts: Buffer[] = [];
		let size = 0;
		let done = false;
		const finish = (err: unknown, line?: string) => {
			if (done) return;
			done = true;
			input.destroy();
			unzst.destroy();
			if (err) reject(isFsError(err) ? err : new CodexDataError(errorText(err)));
			else resolve(line ?? "");
		};
		input.on("error", (e) => finish(e));
		unzst.on("error", (e) => finish(e));
		unzst.on("data", (chunk: Buffer) => {
			const nl = chunk.indexOf(10);
			if (nl >= 0) return finish(undefined, Buffer.concat([...parts, chunk.subarray(0, nl)]).toString("utf8"));
			parts.push(chunk);
			size += chunk.length;
			if (size > max) finish(undefined, "");
		});
		unzst.on("end", () => finish(undefined, ""));
		input.pipe(unzst);
	});
}

const zstdDecompress = zstd.zstdDecompress ? promisify(zstd.zstdDecompress) : undefined;

/**
 * A compressed thread's text, read whole without blocking (at most `maxBytes` of it). Decoding
 * errors, and a thread over the limit, are a `CodexDataError`; filesystem errors are thrown as they are.
 */
export async function readZstText(path: string, maxBytes = ZST_MAX_BYTES): Promise<string> {
	if (!zstdDecompress) return "";
	const data = await fsp.readFile(path);
	let text: string;
	try {
		text = (await zstdDecompress(data, { maxOutputLength: Math.max(1, maxBytes) })).toString("utf8");
	} catch (e) {
		const msg = String((e as Error)?.message ?? e);
		throw (e as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE" ? new CodexTooLarge(msg) : new CodexDataError(msg);
	}
	if (cutOff(data.length, text)) throw new CodexDataError("the archive is cut off");
	return text;
}

/**
 * Whether decompressed text looks cut off. Node's zstd reports no error for an archive that ends
 * early; it just gives less (often nothing). Codex ends every line with a newline, so an archive that
 * gives nothing, or ends mid-line, is incomplete.
 */
function cutOff(inputBytes: number, text: string): boolean {
	return inputBytes > 0 && (text.length === 0 || !text.endsWith("\n"));
}

/**
 * A compressed thread's lines, decompressed as a stream and handed over one at a time, so a large
 * archive neither blocks Obsidian nor is held whole. More than `maxBytes` is a `CodexTooLarge`;
 * other decoding errors a `CodexDataError`; filesystem errors are thrown as they are.
 */
export function streamZstLines(path: string, onLine: (line: string) => void, maxBytes = ZST_MAX_BYTES): Promise<void> {
	return new Promise((resolve, reject) => {
		const input = createReadStream(path);
		const unzst = zstdStream();
		const decoder = new StringDecoder("utf8");
		let rest = "";
		let size = 0;
		let done = false;
		const finish = (err?: unknown) => {
			if (done) return;
			done = true;
			input.destroy();
			unzst.destroy();
			if (!err) resolve();
			else reject(err instanceof CodexDataError || isFsError(err) ? err : new CodexDataError(errorText(err)));
		};
		const lines = (text: string) => {
			for (const l of text.split("\n")) if (l.trim()) onLine(l);
		};
		input.on("error", (e) => finish(e));
		unzst.on("error", (e) => finish(e));
		unzst.on("data", (chunk: Buffer) => {
			if (done) return;
			size += chunk.length;
			if (size > maxBytes) return finish(new CodexTooLarge(`decompresses to more than ${maxBytes} bytes`));
			const text = rest + decoder.write(chunk);
			const cut = text.lastIndexOf("\n");
			rest = text.slice(cut + 1);
			try {
				if (cut >= 0) lines(text.slice(0, cut));
			} catch (e) {
				finish(e);
			}
		});
		unzst.on("end", () => {
			if (done) return;
			const last = rest + decoder.end();
			// An unfinished last line (or nothing at all) means the archive was cut off; see `cutOff`.
			finish(size === 0 || last.length > 0 ? new CodexDataError("the archive is cut off") : undefined);
		});
		input.pipe(unzst);
	});
}

/** Parse JSONL text, skipping lines that aren't JSON. */
function parseLines(lines: Iterable<string>): unknown[] {
	const out: unknown[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			/* a corrupt or partial line: skip */
		}
	}
	return out;
}


/** How far past a range's end to read to finish the line that crosses it. */
const LINE_OVERRUN = 1024 * 1024;

/**
 * The whole lines of a file that start in `[from, to)`: a line cut by `from` is left out (it belongs
 * to the range before), and the line crossing `to` is finished, reading at most `LINE_OVERRUN` past.
 * A missing file has no lines.
 */
export async function readLines(path: string, from: number, to: number): Promise<string[]> {
	let fh;
	try {
		fh = await fsp.open(path, "r");
	} catch (e) {
		if (isMissing(e)) return [];
		throw e;
	}
	try {
		// One byte early: if it is a newline, the line at `from` is whole.
		const start = Math.max(0, from - 1);
		const parts: Buffer[] = [];
		let pos = start;
		const limit = to + LINE_OVERRUN;
		while (pos < limit) {
			const buf = Buffer.alloc(Math.min(256 * 1024, limit - pos));
			const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
			if (!bytesRead) break;
			const chunk = buf.subarray(0, bytesRead);
			parts.push(chunk);
			pos += bytesRead;
			// Past `to`, stop once the line in progress is finished.
			if (pos >= to && chunk.indexOf(10, Math.max(0, to - (pos - bytesRead))) >= 0) break;
		}
		const data = Buffer.concat(parts);
		let i = 0;
		if (from > 0) {
			// Skip the line cut by `from` (if the byte before `from` is a newline, nothing is skipped).
			const nl = data.indexOf(10);
			if (nl < 0) return [];
			i = nl + 1;
		}
		const out: string[] = [];
		while (i < data.length && start + i < to) {
			const nl = data.indexOf(10, i);
			if (nl < 0) break; // unfinished
			out.push(data.toString("utf8", i, nl));
			i = nl + 1;
		}
		return out;
	} finally {
		await fh.close();
	}
}

/** Thread names Codex keeps in `session_index.jsonl` (the last line for an id wins). */
export function parseThreadNames(text: string): Map<string, string> {
	const names = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const j = rec(parseJson(line));
			const id = asText(j?.id);
			const name = asText(j?.thread_name)?.trim();
			if (id && name) names.set(id.toLowerCase(), name);
		} catch {
			/* skip */
		}
	}
	return names;
}

/** Whether a thread that ran in `cwd` belongs to the vault at `vault` (the folder or one inside it). */
export function inVaultFolder(cwd: string | undefined, vault: string): boolean {
	if (!cwd || !vault) return false;
	const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
	const c0 = norm(cwd);
	const v0 = norm(vault);
	// Drive letters and UNC shares (`\\server\share`, now `//server/share`) are Windows paths: case is ignored.
	const isWin = (p: string) => /^[A-Za-z]:(\/|$)|^\/\//.test(p);
	const win = isWin(v0) || isWin(c0);
	const c = win ? c0.toLowerCase() : c0;
	const v = win ? v0.toLowerCase() : v0;
	return c === v || c.startsWith(v + "/");
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** The text of a message's parts (`[{ type, text }]`) or of a plain string. */
function partsText(c: unknown): string {
	if (typeof c === "string") return c;
	if (!Array.isArray(c)) return "";
	return c
		.map((x: Rec) => (x && typeof x.text === "string" ? x.text : ""))
		.filter(Boolean)
		.join("\n");
}

/**
 * What the person typed, without what Codex wraps around it: the tags of an answer to a question,
 * and the list of attached files ("# Files mentioned by the user:" … "## My request:").
 */
export function typedText(t: unknown): string {
	let s = scalar(t).replace(/<\/?send_user_message_question_reply>/g, "");
	const i = s.indexOf("# Files mentioned by the user:");
	if (i >= 0) {
		const rest = s.slice(i);
		const m = /\n## My request[^\n]*:[ \t]*\n?/.exec(rest);
		s = s.slice(0, i) + (m ? "\n" + rest.slice(m.index + m[0].length) : "");
	}
	return s.trim();
}

/** The flag after which a shell's arguments are the script: `-c`, `-lc`, PowerShell's `-Command`, cmd's `/c`. */
const SCRIPT_FLAG = /^(-l?c|-Command|\/c)$/i;
/** Programs whose script flag introduces a script (others, such as `git -c` or `python -c`, are shown whole). */
const SHELLS = /^(bash|sh|zsh|fish|dash|ksh|pwsh|powershell|cmd)(\.exe)?$/i;

/**
 * A shell call as the tool it ran in and its script: `["bash", "-lc", "x"]` is Bash running `x`, and
 * `[".../pwsh.exe", "-Command", "x"]` (Codex on Windows) is PowerShell running `x`. Other programs'
 * argv is shown whole.
 */
function shellCall(c: unknown): { name: "Bash" | "PowerShell"; command: string } {
	if (!Array.isArray(c)) return { name: "Bash", command: scalar(c) };
	const args = c.map(String);
	const exe = (args[0] ?? "").split(/[\\/]/).pop() ?? "";
	const name = /^(pwsh|powershell)(\.exe)?$/i.test(exe) ? "PowerShell" : "Bash";
	if (!SHELLS.test(exe)) return { name, command: args.join(" ") };
	const flag = args.findIndex((a, i) => i > 0 && i < args.length - 1 && SCRIPT_FLAG.test(a));
	return { name, command: flag > 0 ? args.slice(flag + 1).join(" ") : args.join(" ") };
}

/**
 * The removed and added lines of a diff (what Claude Code's Edit calls old and new). In a unified
 * diff the file headers (`---`, `+++`, `diff`, `index`) come before the first hunk; after it, every
 * `-` and `+` line is content, even one that reads `--- x`. `apply_patch` bodies have no file headers.
 */
function diffSides(d: unknown, unified: boolean): { del: string; add: string } {
	const add: string[] = [];
	const del: string[] = [];
	let inHunk = !unified;
	for (const l of scalar(d).split("\n")) {
		if (l.startsWith("@@")) {
			inHunk = true;
			continue;
		}
		if (!inHunk) continue; // headers before the first hunk
		if (l.startsWith("\\ No newline")) continue;
		if (l[0] === "+") add.push(l.slice(1));
		else if (l[0] === "-") del.push(l.slice(1));
	}
	return { del: del.join("\n"), add: add.join("\n") };
}

/**
 * The files of an `apply_patch` input (`*** Add|Update|Delete File: x` blocks). A file renamed with
 * `*** Move to: y` is reported at its destination, where it is now.
 */
function patchFiles(text: unknown): { type: string; file: string; del: string; add: string }[] {
	const out: { type: string; file: string; body: string[] }[] = [];
	let cur: (typeof out)[number] | undefined;
	for (const l of scalar(text).split("\n")) {
		const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(l);
		const move = /^\*\*\* Move to: (.+)$/.exec(l);
		if (m) out.push((cur = { type: m[1].toLowerCase(), file: m[2].trim(), body: [] }));
		else if (move && cur) cur.file = move[1].trim();
		else if (cur && !/^\*\*\* (Begin Patch|End Patch|End of File)/.test(l)) cur.body.push(l);
	}
	return out.map((x) => ({ type: x.type, file: x.file, ...diffSides(x.body.join("\n"), false) }));
}

/**
 * A tool output as a Claude-style tool result: text, or text and image blocks when the output has
 * images (MCP image parts, `{ type: "image", data, mimeType }`, and Codex's data-URL `input_image` parts).
 */
function resultContent(x: unknown): string | Rec[] {
	if (typeof x === "string") return x;
	if (!Array.isArray(x)) return "";
	const blocks: Rec[] = [];
	let images = false;
	const image = (mediaType: string, data: string) => {
		blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data } });
		images = true;
	};
	for (const p of x as Rec[]) {
		if (!p || typeof p !== "object") continue;
		if (typeof p.text === "string") blocks.push({ type: "text", text: p.text });
		else if (p.type === "image" && typeof p.data === "string") image(asText(p.mimeType) || asText(p.mime_type) || "image/png", p.data);
		else if (p.type === "input_image" || p.type === "image_url") {
			const url = typeof p.image_url === "string" ? p.image_url : rec(p.image_url)?.url;
			const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(typeof url === "string" ? url : "");
			if (m) image(m[1], m[2]);
		}
	}
	return images ? blocks : blocks.map((b) => b.text).join("\n");
}

const SHELL_CALLS = /^(shell|shell_command|exec_command|local_shell|unified_exec|container\.exec)$/;
/** Raw calls kept in the current format too: no item reports them. */
const RAW_ALWAYS = /^(request_user_input|update_plan)/;

/**
 * Turns the records of one Codex thread, in order, into Claude Code–style records. Keep one per
 * thread (it remembers the format generation, the model, open calls and the last stop reason).
 */
export class CodexTranslator {
	/** The current format (item_completed events) has been seen: raw calls repeat it. */
	private items = false;
	private model: string | undefined;
	/** Stop reason of the last assistant record made, repeated on usage-only records. */
	private stop: string | null = null;
	private n = 0;
	private lastTotal: number | undefined;
	private lastTs = 0;
	/** Calls emitted and not yet answered, by id, with their tool names. Only these take an output. */
	private open = new Map<string, string>();
	/** apply_patch calls over several files: the extra ids their output answers too. */
	private fanOut = new Map<string, number>();
	/** The last turn start or end, usage and model seen while priming. */
	private primedTurn: Rec | undefined;
	private primedUsage: Rec | undefined;
	private primedModel: Rec | undefined;
	/** `view_image` calls (current format) by id, with their paths, until their ImageView item comes. */
	private rawImages = new Map<string, string>();
	/** Their outputs, when one comes before the item. */
	private rawImageOutputs = new Map<string, unknown>();
	/** A `view_image` call's id → the key of the Read call made for its ImageView item, until its output comes. */
	private imageAlias = new Map<string, string>();
	private priming = false;

	/**
	 * @param cwd where the thread runs, put on every record; relative file paths are resolved against it
	 * @param born for a sub-agent, when it was started: earlier records are its parent's history
	 * @param ns for a sub-agent's thread, a prefix for its call ids: the threads of a session share one
	 *   map of calls, and ids (Codex's, or the ones made up for items without one) can repeat across threads
	 */
	constructor(
		private readonly cwd?: string,
		private readonly born?: number,
		private readonly ns?: string,
	) {}

	/** A call id, unique across the session's threads. */
	private key(id: string): string {
		return this.ns ? `${this.ns}/${id}` : id;
	}

	/**
	 * The thread is in the current format (it has `item_completed` events): its raw calls repeat items,
	 * so they aren't shown. Known from the head or tail of a long thread before any item is translated.
	 */
	useItems(): void {
		this.items = true;
	}

	/**
	 * Learn the state left by records that won't be shown (those before the part of a long thread that
	 * is read): the format, the model, open calls and whether a turn is open. Returns the records that
	 * carry that state over (the last turn start or end).
	 */
	prime(records: Iterable<unknown>): Rec[] {
		this.priming = true;
		this.primedTurn = this.primedUsage = this.primedModel = undefined;
		try {
			for (const r of records) this.translate(r);
		} finally {
			this.priming = false;
		}
		// Calls opened before the read part can't be shown: their outputs, if read, are ignored.
		this.open.clear();
		this.imageAlias.clear();
		// The latest usage is carried over, so a repeat of the same count in the tail stays deduplicated.
		// (Read through a cast: the assignments above narrow these to undefined, but translate() sets them.)
		const kept = [this.primedModel, this.primedUsage, this.primedTurn] as (Rec | undefined)[];
		return kept.filter((r): r is Rec => !!r);
	}

	/** A file path as an absolute one: file URLs converted, relative paths resolved against the thread's folder. */
	private abs(p: unknown): unknown {
		if (typeof p !== "string" || !p) return p;
		let s = p;
		if (/^file:\/\//i.test(s)) {
			try {
				s = fileURLToPath(s);
			} catch {
				return p;
			}
		}
		if (WINDOWS_PATH.test(s) || s.startsWith("/") || !this.cwd) return s;
		const cwd = /^file:\/\//i.test(this.cwd) ? fileURLToPath(this.cwd) : this.cwd;
		return WINDOWS_PATH.test(cwd) ? win32.join(cwd, s) : posix.join(cwd, s);
	}

	translate(record: unknown): Rec[] {
		const r = rec(record);
		if (!r) return [];
		if (r.type !== "event_msg" && r.type !== "response_item" && r.type !== "turn_context") return [];
		const parsed = Date.parse(asText(r.timestamp) ?? "");
		if (this.born && Number.isFinite(parsed) && parsed < this.born) {
			// The parent's history, not shown; it still says which format the thread uses.
			if (rec(r.payload)?.type === "item_completed") this.items = true;
			return [];
		}
		// A line without a time takes the last one: the lines of a file are in order.
		const t = Math.max(Number.isFinite(parsed) ? parsed : 0, this.lastTs);
		this.lastTs = t;
		const p: Rec = rec(r.payload) ?? {};
		const out: Rec[] = [];
		const iso = (ms: number) => new Date(ms || t).toISOString();
		const base = (ms = t) => ({ timestamp: iso(ms), ...(this.cwd ? { cwd: this.cwd } : {}) });
		const user = (content: unknown, ms = t) => out.push({ type: "user", ...base(ms), message: { role: "user", content } });
		const assistant = (content: Rec[], stop: string | null, ms = t, usage?: Rec) => {
			this.stop = stop;
			const rec = {
				type: "assistant",
				...base(ms),
				message: { id: `codex-${this.n++}`, role: "assistant", model: this.model, content, stop_reason: stop, ...(usage ? { usage } : {}) },
			};
			out.push(rec);
			if (this.priming && usage) this.primedUsage = rec;
		};
		/** Answer a call (by its key, see `key`). */
		const answer = (key: string, content: unknown, isError: boolean) => {
			if (!this.open.delete(key)) return;
			user([{ type: "tool_result", tool_use_id: key, content: Array.isArray(content) ? content : scalar(content).trimEnd(), is_error: isError }]);
		};
		const result = (id: string, text: unknown, isError: boolean) => answer(this.key(id), text, isError);
		/** Close calls still open: a question answered in a typed reply, or everything when a turn ends. */
		const closeOpen = (which: (name: string) => boolean, text: string, isError: boolean) => {
			for (const [key, name] of [...this.open]) if (which(name)) answer(key, text, isError);
		};
		const typed = (text: unknown) => {
			const s = typedText(text);
			// What the person types next answers a question still open (when no output for it came).
			closeOpen((n) => n === "AskUserQuestion", s, false);
			if (s) user(s);
		};
		const say = (text: unknown, final: boolean) => {
			const s = scalar(text).trim();
			if (s) assistant([{ type: "text", text: s }], final ? "end_turn" : null);
		};
		const call = (id: string, name: string, input: Rec, at?: number) => {
			const key = this.key(id);
			if (!this.priming) this.open.set(key, name);
			// A call is placed when it started, never before what the file already said.
			const when = at && at <= t ? Math.max(at, 0) : t;
			assistant([{ type: "tool_use", id: key, name, input }], "tool_use", when);
		};
		const turn = (open: boolean) => {
			const rec = { type: "turn", ...base(), open };
			out.push(rec);
			if (this.priming) this.primedTurn = rec;
		};

		if (r.type === "turn_context") {
			if (typeof p.model === "string" && p.model) {
				this.model = p.model;
				// Shown at once, not only with the next answer or call.
				const rec = { type: "model", ...base(), model: p.model };
				out.push(rec);
				if (this.priming) this.primedModel = rec;
			}
			return this.priming ? [] : out;
		}

		if (r.type === "event_msg") {
			switch (p.type) {
				case "task_started":
				case "turn_started":
					turn(true);
					break;
				case "task_complete":
				case "turn_complete":
				case "turn_aborted": {
					// The turn is over (or was stopped): calls still open won't be answered.
					const aborted = p.type === "turn_aborted";
					closeOpen(() => true, aborted ? "Stopped: the turn was interrupted." : "", aborted);
					assistant([], "end_turn");
					turn(false);
					break;
				}
				case "user_message":
					if (!this.items) typed(p.message);
					break;
				case "agent_message":
					if (!this.items) say(p.message, p.phase === "final_answer");
					break;
				case "token_count": {
					const info = rec(p.info);
					const u = rec(info?.last_token_usage);
					const total = finite(rec(info?.total_token_usage)?.total_tokens);
					// The same numbers are written again when only the rate limits moved.
					if (!info || !u || (total !== undefined && total === this.lastTotal)) break;
					this.lastTotal = total;
					const cached = finite(u.cached_input_tokens) || 0;
					const usage: Rec = { input_tokens: Math.max(0, (finite(u.input_tokens) || 0) - cached), cache_read_input_tokens: cached, output_tokens: finite(u.output_tokens) || 0 };
					const window = finite(info.model_context_window);
					if (window && window > 0) usage.context_window = window;
					assistant([], this.stop, t, usage);
					break;
				}
				case "item_completed":
					{
						const item = rec(p.item);
						if (item) this.item(item, p, { typed, say, call, result, answer });
					}
					break;
			}
			return this.priming ? [] : out;
		}

		// response_item: what the model sent, raw.
		const isCall = p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call";
		const id = scalar(p.call_id) || scalar(p.id);
		if (isCall && id) {
			let a: Rec = {};
			if (p.type === "custom_tool_call") a = { input: p.input };
			else if (p.type === "local_shell_call") a = rec(p.action) ?? {};
			else {
				try {
					const v = typeof p.arguments === "string" ? parseJson(p.arguments) : p.arguments;
					a = rec(v) ?? a;
				} catch {
					/* not JSON */
				}
			}
			const name = scalar(p.name) || (p.type === "local_shell_call" ? "shell" : "");
			if (this.items && name === "view_image") {
				// Its ImageView item comes with the path only; the image is in this call's output.
				if (!this.priming) this.rawImages.set(id, scalar(this.abs(a.path)));
				return [];
			}
			// Questions and plans have no item of their own, so they're read raw in both generations.
			if (this.items && !RAW_ALWAYS.test(name)) return [];
			if (/^request_user_input/.test(name)) {
				const qs = Array.isArray(a.questions) ? a.questions : [];
				call(id, "AskUserQuestion", { questions: qs.map((q: Rec) => ({ question: q?.question || q?.title || "", options: Array.isArray(q?.options) ? q.options : [] })) });
			} else if (SHELL_CALLS.test(name)) {
				const sh = shellCall(a.command ?? a.cmd);
				call(id, sh.name, { command: sh.command });
			} else if (name === "apply_patch") {
				const files = patchFiles(a.input ?? a.patch);
				if (!files.length) call(id, "Edit", { file_path: "", old_string: "", new_string: scalar(a.input ?? a.patch).slice(0, 500) });
				if (files.length > 1) this.fanOut.set(id, files.length);
				files.forEach((f, i) => {
					const cid = i ? `${id}:${i}` : id;
					if (f.type === "add") call(cid, "Write", { file_path: this.abs(f.file), content: f.add });
					else call(cid, "Edit", { file_path: this.abs(f.file), old_string: f.del, new_string: f.add });
				});
			} else if (name === "update_plan") {
				const plan = Array.isArray(a.plan) ? a.plan : [];
				call(id, "TodoWrite", { todos: plan.map((x: Rec) => ({ content: x?.step || "", status: x?.status || "pending" })) });
			} else if (name === "view_image") call(id, "Read", { file_path: this.abs(a.path) });
			else if (name) call(id, scalar(p.namespace) ? `${scalar(p.namespace).replace(/::$/, "")}__${name}` : name, a);
			return this.priming ? [] : out;
		}
		if ((p.type === "function_call_output" || p.type === "custom_tool_call_output" || p.type === "local_shell_call_output") && id) {
			// The image of a `view_image` call, for its ImageView item's Read call (or kept until the item comes).
			const alias = this.imageAlias.get(id);
			if (alias) {
				this.imageAlias.delete(id);
				answer(alias, resultContent(p.output), false);
				return this.priming ? [] : out;
			}
			if (this.rawImages.has(id)) {
				this.rawImageOutputs.set(id, p.output);
				return [];
			}
			// Only calls emitted here take an output (in the current format, the item already carried it).
			if (!this.open.has(this.key(id))) return [];
			// An asynchronous question is accepted at once: it's answered by what the person types next.
			if (this.open.get(this.key(id)) === "AskUserQuestion" && isAccepted(p.output)) return [];
			let text: unknown = p.output;
			let err = false;
			if (typeof text === "string" && text[0] === "{") {
				try {
					const j = rec(parseJson(text));
					if (j && ("output" in j || "metadata" in j)) {
						const code = rec(j.metadata)?.exit_code;
						err = typeof code === "number" && code !== 0;
						text = j.output ?? "";
					}
				} catch {
					/* plain text */
				}
			} else if (text && typeof text === "object" && !Array.isArray(text)) {
				err = (text as Rec).success === false;
				text = (text as Rec).content ?? "";
			} else if (typeof text === "string" && /^failed to parse function arguments\b/.test(text)) {
				// Codex refused the call as written (the model retries): it never ran, nor asked anything.
				err = true;
			}
			result(id, resultContent(text), err);
			for (let i = 1; i < (this.fanOut.get(id) ?? 0); i++) result(`${id}:${i}`, "", err);
			return this.priming ? [] : out;
		}
		if (p.type === "web_search_call" && !this.items && id) {
			call(id, "WebSearch", { query: rec(p.action)?.query || "" });
			result(id, "", false); // no output record follows
		}
		return this.priming ? [] : out;
	}

	/** One `item_completed` event (the current format): the call and its result together. */
	private item(
		it: Rec,
		p: Rec,
		f: {
			typed: (text: unknown) => void;
			say: (text: unknown, final: boolean) => void;
			call: (id: string, name: string, input: Rec, at?: number) => void;
			result: (id: string, content: unknown, isError: boolean) => void;
			answer: (key: string, content: unknown, isError: boolean) => void;
		},
	) {
		this.items = true;
		const id = scalar(it.id) || `codex-item-${this.n}`;
		const at = Number(p.started_at_ms) || undefined;
		switch (it.type) {
			case "UserMessage":
				f.typed(partsText(it.content));
				return;
			case "AgentMessage":
				f.say(partsText(it.content), it.phase === "final_answer");
				return;
			case "CommandExecution": {
				const sh = shellCall(it.command);
				f.call(id, sh.name, { command: sh.command }, at);
				const output = it.aggregated_output != null ? scalar(it.aggregated_output) : [scalar(it.stdout), scalar(it.stderr)].filter(Boolean).join("\n");
				f.result(id, output, it.status === "failed" || (typeof it.exit_code === "number" && it.exit_code !== 0));
				return;
			}
			case "FileChange": {
				const changes = Object.entries(rec(it.changes) ?? {});
				changes.forEach(([file, change], i) => {
					const c = rec(change);
					const cid = i ? `${id}:${i}` : id;
					const d = diffSides(c?.unified_diff, true);
					const path = this.abs(file);
					if (c?.type === "add") f.call(cid, "Write", { file_path: path, content: c.content != null ? scalar(c.content) : d.add }, at);
					else f.call(cid, "Edit", { file_path: path, old_string: c?.type === "delete" && c.content != null ? scalar(c.content) : d.del, new_string: d.add }, at);
					f.result(cid, "", it.status === "failed");
				});
				return;
			}
			case "McpToolCall":
				f.call(id, `mcp__${asText(it.server) || "mcp"}__${asText(it.tool) || "tool"}`, rec(it.arguments) ?? {}, at);
				f.result(id, resultContent(rec(it.result)?.content), it.status === "failed" || !!rec(it.result)?.isError);
				return;
			case "ImageView": {
				const path = scalar(this.abs(it.path));
				f.call(id, "Read", { file_path: path }, at);
				// The image comes in the output of the `view_image` call for the same path: wait for it.
				const same = (a: string) => (WINDOWS_PATH.test(a) ? a.toLowerCase() === path.toLowerCase() : a === path);
				const raw = [...this.rawImages].find(([, p]) => same(p))?.[0];
				if (raw === undefined) return f.result(id, "", false);
				this.rawImages.delete(raw);
				if (this.rawImageOutputs.has(raw)) {
					f.answer(this.key(id), resultContent(this.rawImageOutputs.get(raw)), false);
					this.rawImageOutputs.delete(raw);
				} else this.imageAlias.set(raw, this.key(id));
				return;
			}
			case "Extension": {
				const kind = scalar(it.kind);
				if (kind.startsWith("image_gen.")) {
					f.call(id, "image_gen", { prompt: (scalar(it.revisedPrompt) || scalar(it.prompt)).slice(0, 300) }, at);
					f.result(id, typeof it.savedPath === "string" ? it.savedPath : "", it.status === "failed" || !!it.failure);
				} else if (kind.startsWith("web.")) {
					const a: Rec = rec(it.action) ?? {};
					if (a.url) f.call(id, "WebFetch", { url: a.url }, at);
					else f.call(id, "WebSearch", { query: it.query || a.query || (Array.isArray(a.queries) ? a.queries[0] : "") || "" }, at);
					const found = (Array.isArray(it.results) ? (it.results as unknown[]) : []).map(rec).filter((x) => x !== undefined);
					f.result(id, found.slice(0, 6).map((x) => scalar(x.title) + (scalar(x.url) ? ` · ${scalar(x.url)}` : "")).join("\n"), it.status === "failed");
				}
				return;
			}
			default:
				return;
		}
	}
}

/** The first thing the person typed, found in the head of a thread too long to read whole. */
export function codexFirstPrompt(lines: Iterable<string>): string | undefined {
	for (const line of lines) {
		if (!line.includes('"user_message"') && !line.includes('"UserMessage"')) continue;
		let j: Rec | undefined;
		try {
			j = rec(parseJson(line));
		} catch {
			continue;
		}
		const p = rec(j?.payload) ?? {};
		const item = rec(p.item);
		const t = p.type === "user_message" ? typedText(p.message) : p.type === "item_completed" && item?.type === "UserMessage" ? typedText(partsText(item.content)) : "";
		if (t) return t;
	}
	return undefined;
}

/** How many of the last bytes read are remembered, to notice a rewritten file. */
const MARK_BYTES = 256;

/** `length` bytes of a file from `at` (fewer at its end). */
async function readBytes(path: string, at: number, length: number): Promise<Buffer> {
	const fh = await fsp.open(path, "r");
	try {
		const buf = Buffer.alloc(length);
		const { bytesRead } = await fh.read(buf, 0, length, at);
		return buf.subarray(0, bytesRead);
	} finally {
		await fh.close();
	}
}

/** How much of a long thread, before the part that is read, is looked at for the state it leaves. */
export const PRIME_BYTES = 2 * 1024 * 1024;
/** How much of a long thread's start is looked at for its first prompt. */
export const CODEX_HEAD_BYTES = 1024 * 1024;
/**
 * How far before the primed part a long thread is searched for the turn it is in, when that part has
 * no turn start or end (a turn of many megabytes). A turn that started further back isn't seen as open.
 */
export const TURN_SCAN_BYTES = 64 * 1024 * 1024;

const TURN_EVENT = /"type":\s*"(task_started|turn_started|task_complete|turn_complete|turn_aborted)"/;
const TURN_CONTEXT = /"type":\s*"turn_context"/;
const ITEM_EVENT = /"type":\s*"item_completed"/;

/**
 * The last turn start or end, and the last turn context, before `end`: searched backwards in steps of
 * `PRIME_BYTES`, up to `limit` bytes. Returns their lines in file order ([] when none is found).
 */
async function turnBefore(path: string, end: number, limit = TURN_SCAN_BYTES): Promise<string[]> {
	let turn: string | undefined;
	let context: string | undefined;
	for (let to = end; to > 0 && end - to < limit && !(turn && context); to -= PRIME_BYTES) {
		const lines = await readLines(path, Math.max(0, to - PRIME_BYTES), to);
		for (let i = lines.length - 1; i >= 0 && !(turn && context); i--) {
			if (!turn && TURN_EVENT.test(lines[i])) turn = lines[i];
			else if (!context && TURN_CONTEXT.test(lines[i])) context = lines[i];
		}
		if (turn) break; // the turn's own context, if any, comes after its start
	}
	// Either way the context is the latest model known before the primed part; keep file order.
	return [turn, context].filter((l): l is string => !!l).sort((a, b) => recordTime(a) - recordTime(b));
}

/** A JSONL line's timestamp, for ordering (0 when it has none). */
function recordTime(line: string): number {
	const m = /"timestamp":\s*"([^"]+)"/.exec(line);
	const t = m ? Date.parse(m[1]) : NaN;
	return Number.isFinite(t) ? t : 0;
}

/**
 * New records of one thread, translated. A plain file is followed like a Claude transcript (read
 * from its tail at first, with the state before the tail primed); a compressed one is streamed
 * once (`stale()` says when it changed, which needs the session rebuilt).
 */
export class CodexThreadReader {
	readonly translator: CodexTranslator;
	private tail: JsonlTail | undefined;
	private primed = false;
	/** Records read from the tail but not yet applied (a read after it failed): applied next time. */
	private pending: unknown[] | undefined;
	/** Signature (mtime and size) of the compressed file when read, or when found unreadable. */
	private zstSig = "";
	/** The compressed file couldn't be decoded (at `zstSig`): it is left out of replay and recaps. */
	bad = false;
	/** A read stopped partway after applying records: only rebuilding the session reads it right. */
	private broken = false;
	/** The compressed file was found bad after records from it were applied: its signature then. */
	badAfterApplying: string | undefined;
	/** The last bytes read from a plain file, where they were, and the file's id: to notice a rewrite. */
	private mark: { at: number; bytes: Buffer; ino: number } | undefined;
	/** The plain file's signature when the mark was last checked. */
	private markChecked = "";
	/** The first prompt, from the head of a long thread (once read). */
	firstPrompt: string | undefined;
	private headRead = false;

	/** @param ns a sub-agent thread's prefix for call ids (see `CodexTranslator`) */
	constructor(
		readonly file: RolloutFile,
		head: CodexHead,
		ns?: string,
	) {
		this.translator = new CodexTranslator(head.cwd, head.born, ns);
		if (!file.zst) this.tail = new JsonlTail(file.path);
	}

	private async sig(): Promise<string | undefined> {
		try {
			const st = await fsp.stat(this.file.path);
			return `${st.mtimeMs}:${st.size}`;
		} catch (e) {
			if (isMissing(e)) return undefined;
			throw e;
		}
	}

	/** Whether the file changed in a way that can't be read on from where this reader is: the session must be rebuilt. */
	async stale(): Promise<boolean> {
		if (this.broken) return true;
		if (this.tail) {
			// Truncated, replaced or rewritten: reading on would repeat what was read, or start mid-file.
			let st;
			try {
				st = await fsp.stat(this.file.path);
			} catch (e) {
				if (isMissing(e)) return false;
				throw e;
			}
			if (this.tail.size > 0 && st.size < this.tail.size) return true;
			const mark = this.mark;
			if (!mark) return false;
			if (mark.ino && st.ino && st.ino !== mark.ino) return true; // another file now
			// Appending leaves the bytes already read as they were: check them (once per change).
			const sig = `${st.mtimeMs}:${st.size}`;
			if (sig === this.markChecked) return false;
			const now = await readBytes(this.file.path, mark.at, mark.bytes.length);
			this.markChecked = sig;
			return !now.equals(mark.bytes);
		}
		if (!this.zstSig) return false;
		const sig = await this.sig();
		return sig !== undefined && sig !== this.zstSig;
	}

	/** Translate what is new and hand each record to `apply`. Returns how many were applied. */
	async read(apply: (rec: Rec) => void): Promise<number> {
		return this.tail ? this.readTail(this.tail, apply) : this.readZst(apply);
	}

	private async readTail(tail: JsonlTail, apply: (rec: Rec) => void): Promise<number> {
		// The tail has moved past these once read, so keep them until they are applied.
		const fresh = await tail.read();
		this.pending = this.pending ? this.pending.concat(fresh) : fresh;
		const start = tail.startOffset;
		// A long thread is read from its tail. Read what the skipped part says first (all reads before
		// anything changes, so a failed one is simply retried): the state it leaves, and the first prompt.
		// `start + 1`: a line starting exactly at `start` is one the tail drops as possibly partial.
		const primeFrom = Math.max(0, start - PRIME_BYTES);
		let primeLines = !this.primed && start > 0 ? await readLines(this.file.path, primeFrom, start + 1) : undefined;
		const headLines = !this.headRead && start > 0 ? await readLines(this.file.path, 0, Math.min(CODEX_HEAD_BYTES, start + 1)) : undefined;
		// A turn longer than the primed part started further back: find it, so an open turn is still seen.
		if (primeLines && primeFrom > 0 && !primeLines.some((l) => TURN_EVENT.test(l))) {
			primeLines = [...(await turnBefore(this.file.path, primeFrom)), ...primeLines];
		}
		let n = 0;
		if (primeLines) {
			// The format, from anywhere it shows: otherwise raw calls before the tail's first item are shown
			// as calls of their own (doubling commands, and raising false permission alerts while they run).
			const items = (lines: string[] | undefined) => !!lines?.some((l) => ITEM_EVENT.test(l));
			if (items(headLines) || items(primeLines) || this.pending.some((r) => rec(rec(r)?.payload)?.type === "item_completed")) this.translator.useItems();
			for (const r of this.translator.prime(parseLines(primeLines))) {
				apply(r);
				n++;
			}
		}
		this.primed = true;
		if (headLines) {
			this.firstPrompt = codexFirstPrompt(headLines);
			this.headRead = true;
		}
		const raw = this.pending;
		this.pending = undefined;
		for (const r of raw) {
			for (const out of this.translator.translate(r)) {
				apply(out);
				n++;
			}
		}
		await this.remember(tail);
		return n;
	}

	/** Remember the last bytes read and the file's id, to tell an append from a rewrite later (see `stale`). */
	private async remember(tail: JsonlTail): Promise<void> {
		// Nothing read since the mark was taken.
		if (this.mark && tail.size === this.mark.at + this.mark.bytes.length) return;
		try {
			const st = await fsp.stat(this.file.path);
			const at = Math.max(0, tail.size - MARK_BYTES);
			this.mark = { at, bytes: await readBytes(this.file.path, at, tail.size - at), ino: Number(st.ino) || 0 };
			this.markChecked = "";
		} catch (e) {
			if (!isMissing(e)) throw e;
		}
	}

	private async readZst(apply: (rec: Rec) => void): Promise<number> {
		const sig = await this.sig();
		if (sig === undefined || sig === this.zstSig) return 0;
		let n = 0;
		try {
			await streamZstLines(this.file.path, (line) => {
				let r: unknown;
				try {
					r = JSON.parse(line);
				} catch {
					return; // a corrupt line: skip
				}
				for (const out of this.translator.translate(r)) {
					apply(out);
					n++;
				}
			});
			this.bad = false;
		} catch (e) {
			if (!(e instanceof CodexDataError)) {
				// A read failure partway: what was applied would be applied again by a retry.
				if (n > 0) this.broken = true;
				throw e;
			}
			// Bad data in this thread only, skipped until the file changes. If records from it were applied
			// already (a question left open, say), the session has to be rebuilt without it.
			this.bad = true;
			if (n > 0) this.badAfterApplying = sig;
		}
		this.zstSig = sig;
		return n;
	}
}

/** How a Codex sub-agent thread is introduced: its role, its task (or nickname), and its parent. */
export function codexMeta(thread: CodexThread): SubagentMeta {
	return { agentType: thread.type, description: thread.name || thread.type || "Sub-agent", nickname: thread.nickname, parentId: thread.parentId };
}
