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
import { promises as fsp, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import * as zlib from "zlib";
import { isMissing } from "./paths";
import { JsonlTail, SubagentMeta } from "./transcript";
import { CodexThread } from "./types";

type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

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

/** Whether this Node can read compressed threads (22.15 / 23.8 and later). */
export function zstdAvailable(): boolean {
	return typeof (zlib as Rec).zstdDecompressSync === "function";
}

/**
 * Every rollout file under `<home>/sessions`, one per thread: when a thread exists in both forms
 * (being compressed, or opened again), the plain file is the live one. A missing folder is empty;
 * other errors are thrown, so the store can tell a failed scan from an empty one.
 */
export async function listRollouts(home: string): Promise<RolloutFile[]> {
	const byId = new Map<string, RolloutFile>();
	const zstd = zstdAvailable();
	const walk = async (dir: string, depth: number) => {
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
				if (depth < 4) await walk(path, depth + 1);
				continue;
			}
			const m = ROLLOUT.exec(e.name);
			if (!m || (m[2] && !zstd)) continue;
			const id = m[1].toLowerCase();
			const was = byId.get(id);
			if (was && !was.zst) continue;
			try {
				const st = await fsp.stat(path);
				byId.set(id, { id, path, mtimeMs: st.mtimeMs, size: st.size, zst: !!m[2] });
			} catch (err) {
				if (!isMissing(err)) throw err; // gone since the listing (compressed meanwhile): skip
			}
		}
	};
	await walk(join(home, "sessions"), 0);
	return [...byId.values()];
}

/** What a thread's first line says about it. */
export interface CodexHead {
	cwd?: string;
	/** The thread that started this one, for a sub-agent. */
	parentId?: string;
	/** Started by another thread (a sub-agent, or a review Codex ran itself): not a session of its own. */
	child: boolean;
	/** When a sub-agent was started: a forked thread may carry its parent's history before that. */
	born?: number;
	nickname?: string;
	role?: string;
	task?: string;
}

/** Parse a thread's first line, or undefined if it isn't a `session_meta` record (yet). */
export function parseHead(line: string): CodexHead | undefined {
	let r: Rec;
	try {
		r = JSON.parse(line);
	} catch {
		return undefined;
	}
	const p = r?.type === "session_meta" && r.payload && typeof r.payload === "object" ? r.payload : undefined;
	if (!p) return undefined;
	const sub = p.source && typeof p.source === "object" ? p.source.subagent : undefined;
	const spawn = sub && typeof sub.thread_spawn === "object" ? sub.thread_spawn : undefined;
	const head: CodexHead = { cwd: typeof p.cwd === "string" ? p.cwd : undefined, child: !!p.parent_thread_id || !!sub };
	if (spawn) {
		const parent = String(spawn.parent_thread_id || p.parent_thread_id || "").toLowerCase();
		if (parent) head.parentId = parent;
		const born = Date.parse(p.timestamp ?? r.timestamp);
		if (Number.isFinite(born)) head.born = born;
		head.nickname = str(p.agent_nickname ?? spawn.agent_nickname);
		head.role = str(p.agent_role ?? spawn.agent_role);
		head.task = str(String(spawn.agent_path ?? "").split("/").pop());
	}
	return head;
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

/** A compressed thread's text, read whole (at most `maxBytes` of it: more throws). */
export async function readZstText(path: string, maxBytes = 512 * 1024 * 1024): Promise<string> {
	const unzst = (zlib as Rec).zstdDecompressSync as ((b: Buffer, o?: Rec) => Buffer) | undefined;
	if (!unzst) return "";
	return unzst(await fsp.readFile(path), { maxOutputLength: Math.max(1, maxBytes) }).toString("utf8");
}

/** A compressed thread's records, read whole. */
export async function readZstRecords(path: string, maxBytes = 512 * 1024 * 1024): Promise<unknown[]> {
	const text = await readZstText(path, maxBytes);
	const out: unknown[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			/* a corrupt line: skip */
		}
	}
	return out;
}

/** Thread names Codex keeps in `session_index.jsonl` (the last line for an id wins). */
export function parseThreadNames(text: string): Map<string, string> {
	const names = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const j = JSON.parse(line);
			if (j?.id && typeof j.thread_name === "string" && j.thread_name.trim()) names.set(String(j.id).toLowerCase(), j.thread_name.trim());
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
	const win = /^[A-Za-z]:|^\/\//.test(vault) || /^[A-Za-z]:/.test(cwd);
	const c = win ? norm(cwd).toLowerCase() : norm(cwd);
	const v = win ? norm(vault).toLowerCase() : norm(vault);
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
	let s = String(t ?? "").replace(/<\/?send_user_message_question_reply>/g, "");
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

/**
 * A shell call as the tool it ran in and its script: `["bash", "-lc", "x"]` is Bash running `x`, and
 * `[".../pwsh.exe", "-Command", "x"]` (Codex on Windows) is PowerShell running `x`.
 */
function shellCall(c: unknown): { name: "Bash" | "PowerShell"; command: string } {
	if (!Array.isArray(c)) return { name: "Bash", command: String(c ?? "") };
	const args = c.map(String);
	const exe = (args[0] ?? "").split(/[\\/]/).pop() ?? "";
	const name = /^(pwsh|powershell)(\.exe)?$/i.test(exe) ? "PowerShell" : "Bash";
	const flag = args.findIndex((a, i) => i > 0 && i < args.length - 1 && SCRIPT_FLAG.test(a));
	return { name, command: flag > 0 ? args.slice(flag + 1).join(" ") : args.join(" ") };
}

/** The removed and added lines of a unified diff (what Claude Code's Edit calls old and new). */
function diffSides(d: unknown): { del: string; add: string } {
	const add: string[] = [];
	const del: string[] = [];
	for (const l of String(d ?? "").split("\n")) {
		if (/^(\+\+\+ |--- |@@|diff |index |\*\*\* )/.test(l)) continue;
		if (l[0] === "+") add.push(l.slice(1));
		else if (l[0] === "-") del.push(l.slice(1));
	}
	return { del: del.join("\n"), add: add.join("\n") };
}

/** The files of an `apply_patch` input (`*** Add|Update|Delete File: x` blocks). */
function patchFiles(text: unknown): { type: string; file: string; del: string; add: string }[] {
	const out: { type: string; file: string; body: string[] }[] = [];
	let cur: (typeof out)[number] | undefined;
	for (const l of String(text ?? "").split("\n")) {
		const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(l);
		if (m) out.push((cur = { type: m[1].toLowerCase(), file: m[2].trim(), body: [] }));
		else if (cur && !/^\*\*\* (Begin|End) Patch/.test(l)) cur.body.push(l);
	}
	return out.map((x) => ({ type: x.type, file: x.file, ...diffSides(x.body.join("\n")) }));
}

const SHELL_CALLS = /^(shell|shell_command|exec_command|local_shell|unified_exec|container\.exec)$/;

function filePath(p: unknown): unknown {
	if (typeof p !== "string" || !/^file:\/\//i.test(p)) return p;
	try {
		return fileURLToPath(p);
	} catch {
		return p;
	}
}

/**
 * Turns the records of one Codex thread, in order, into Claude Code–style records. Keep one per
 * thread (it remembers the format generation, the model, call names and the last stop reason).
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
	/** Names of calls made, by id (for their outputs). */
	private calls = new Map<string, string>();
	/** apply_patch calls over several files: the extra ids their output answers too. */
	private fanOut = new Map<string, number>();

	/**
	 * @param cwd where the thread runs, put on every record (paths in it are relative to that)
	 * @param born for a sub-agent, when it was started: earlier records are its parent's history
	 */
	constructor(
		private readonly cwd?: string,
		private readonly born?: number,
	) {}

	translate(r: Rec): Rec[] {
		if (!r || typeof r !== "object") return [];
		if (r.type !== "event_msg" && r.type !== "response_item" && r.type !== "turn_context") return [];
		const parsed = Date.parse(r.timestamp);
		if (this.born && Number.isFinite(parsed) && parsed < this.born) return [];
		// A line without a time takes the last one: the lines of a file are in order.
		const t = Math.max(Number.isFinite(parsed) ? parsed : 0, this.lastTs);
		this.lastTs = t;
		const p: Rec = r.payload && typeof r.payload === "object" ? r.payload : {};
		const out: Rec[] = [];
		const iso = (ms: number) => new Date(ms || t).toISOString();
		const base = (ms = t) => ({ timestamp: iso(ms), ...(this.cwd ? { cwd: this.cwd } : {}) });
		const user = (content: unknown, ms = t) => out.push({ type: "user", ...base(ms), message: { role: "user", content } });
		const assistant = (content: Rec[], stop: string | null, ms = t, usage?: Rec) => {
			this.stop = stop;
			out.push({
				type: "assistant",
				...base(ms),
				message: { id: `codex-${this.n++}`, role: "assistant", model: this.model, content, stop_reason: stop, ...(usage ? { usage } : {}) },
			});
		};
		const typed = (text: unknown) => {
			const s = typedText(text);
			if (s) user(s);
		};
		const say = (text: unknown, final: boolean) => {
			const s = String(text ?? "").trim();
			if (s) assistant([{ type: "text", text: s }], final ? "end_turn" : null);
		};
		const call = (id: string, name: string, input: Rec, at?: number) => {
			this.calls.set(id, name);
			// A call is placed when it started, never before what the file already said.
			const when = at && at <= t ? Math.max(at, 0) : t;
			assistant([{ type: "tool_use", id, name, input }], "tool_use", when);
		};
		const result = (id: string, text: unknown, isError: boolean) =>
			user([{ type: "tool_result", tool_use_id: id, content: String(text ?? "").trimEnd(), is_error: isError }]);
		const turn = (open: boolean) => out.push({ type: "turn", ...base(), open });

		if (r.type === "turn_context") {
			if (typeof p.model === "string") this.model = p.model;
			return out;
		}

		if (r.type === "event_msg") {
			switch (p.type) {
				case "task_started":
				case "turn_started":
					turn(true);
					return out;
				case "task_complete":
				case "turn_complete":
				case "turn_aborted":
					// The turn is over (or was stopped): it's the person's turn.
					assistant([], "end_turn");
					turn(false);
					return out;
				case "user_message":
					if (!this.items) typed(p.message);
					return out;
				case "agent_message":
					if (!this.items) say(p.message, p.phase === "final_answer");
					return out;
				case "token_count": {
					const info = p.info && typeof p.info === "object" ? p.info : undefined;
					const u = info?.last_token_usage;
					const total = info?.total_token_usage?.total_tokens;
					// The same numbers are written again when only the rate limits moved.
					if (!u || (total != null && total === this.lastTotal)) return out;
					this.lastTotal = total;
					const cached = u.cached_input_tokens || 0;
					const usage: Rec = { input_tokens: Math.max(0, (u.input_tokens || 0) - cached), cache_read_input_tokens: cached, output_tokens: u.output_tokens || 0 };
					if (info.model_context_window > 0) usage.context_window = info.model_context_window;
					assistant([], this.stop, t, usage);
					return out;
				}
				case "item_completed":
					if (p.item && typeof p.item === "object") this.item(p.item, p, t, { typed, say, call, result });
					return out;
				default:
					return out;
			}
		}

		// response_item: what the model sent, raw.
		const isCall = p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call";
		const id = String(p.call_id || p.id || "");
		if (isCall && id) {
			let a: Rec = {};
			if (p.type === "custom_tool_call") a = { input: p.input };
			else if (p.type === "local_shell_call") a = p.action && typeof p.action === "object" ? p.action : {};
			else {
				try {
					const v = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments;
					if (v && typeof v === "object") a = v;
				} catch {
					/* not JSON */
				}
			}
			const name = String(p.name || (p.type === "local_shell_call" ? "shell" : ""));
			// The agent asks the person something, in both generations.
			if (/^request_user_input/.test(name)) {
				const qs = Array.isArray(a.questions) ? a.questions : [];
				call(id, "AskUserQuestion", { questions: qs.map((q: Rec) => ({ question: q?.question || q?.title || "", options: Array.isArray(q?.options) ? q.options : [] })) });
				return out;
			}
			if (this.items) return out;
			if (SHELL_CALLS.test(name)) {
				const sh = shellCall(a.command ?? a.cmd);
				call(id, sh.name, { command: sh.command });
			}
			else if (name === "apply_patch") {
				const files = patchFiles(a.input ?? a.patch);
				if (!files.length) call(id, "Edit", { file_path: "", old_string: "", new_string: String(a.input ?? a.patch ?? "").slice(0, 500) });
				if (files.length > 1) this.fanOut.set(id, files.length);
				files.forEach((f, i) => {
					const cid = i ? `${id}:${i}` : id;
					if (f.type === "add") call(cid, "Write", { file_path: f.file, content: f.add });
					else call(cid, "Edit", { file_path: f.file, old_string: f.del, new_string: f.add });
				});
			} else if (name === "update_plan") {
				const plan = Array.isArray(a.plan) ? a.plan : [];
				call(id, "TodoWrite", { todos: plan.map((x: Rec) => ({ content: x?.step || "", status: x?.status || "pending" })) });
			} else if (name === "view_image") call(id, "Read", { file_path: a.path });
			else if (name) call(id, p.namespace ? `${String(p.namespace).replace(/::$/, "")}__${name}` : name, a);
			return out;
		}
		if ((p.type === "function_call_output" || p.type === "custom_tool_call_output" || p.type === "local_shell_call_output") && id) {
			// In the current format the item already carried the output.
			if (this.items && this.calls.get(id) !== "AskUserQuestion") return out;
			if (!this.calls.has(id)) return out;
			let text: unknown = p.output;
			let err = false;
			if (typeof text === "string" && text[0] === "{") {
				try {
					const j = JSON.parse(text);
					if (j && typeof j === "object" && ("output" in j || "metadata" in j)) {
						err = typeof j.metadata?.exit_code === "number" && j.metadata.exit_code !== 0;
						text = j.output ?? "";
					}
				} catch {
					/* plain text */
				}
			} else if (text && typeof text === "object" && !Array.isArray(text)) {
				err = (text as Rec).success === false;
				text = (text as Rec).content ?? "";
			}
			result(id, partsText(text), err);
			for (let i = 1; i < (this.fanOut.get(id) ?? 0); i++) result(`${id}:${i}`, "", err);
			return out;
		}
		if (p.type === "web_search_call" && !this.items && id) {
			call(id, "WebSearch", { query: p.action?.query || "" });
			result(id, "", false); // no output record follows
		}
		return out;
	}

	/** One `item_completed` event (the current format): the call and its result together. */
	private item(
		it: Rec,
		p: Rec,
		t: number,
		f: {
			typed: (text: unknown) => void;
			say: (text: unknown, final: boolean) => void;
			call: (id: string, name: string, input: Rec, at?: number) => void;
			result: (id: string, text: unknown, isError: boolean) => void;
		},
	) {
		this.items = true;
		const id = String(it.id || `codex-item-${this.n}`);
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
				const output = it.aggregated_output != null ? String(it.aggregated_output) : [it.stdout, it.stderr].filter(Boolean).join("\n");
				f.result(id, output, it.status === "failed" || (typeof it.exit_code === "number" && it.exit_code !== 0));
				return;
			}
			case "FileChange": {
				const changes = it.changes && typeof it.changes === "object" ? Object.entries(it.changes as Rec) : [];
				changes.forEach(([file, c], i) => {
					const cid = i ? `${id}:${i}` : id;
					const d = diffSides(c?.unified_diff);
					if (c?.type === "add") f.call(cid, "Write", { file_path: file, content: c.content != null ? String(c.content) : d.add }, at);
					else f.call(cid, "Edit", { file_path: file, old_string: c?.type === "delete" && c.content != null ? String(c.content) : d.del, new_string: d.add }, at);
					f.result(cid, "", it.status === "failed");
				});
				return;
			}
			case "McpToolCall":
				f.call(id, `mcp__${it.server || "mcp"}__${it.tool || "tool"}`, it.arguments && typeof it.arguments === "object" ? it.arguments : {}, at);
				f.result(id, partsText(it.result?.content), it.status === "failed" || !!it.result?.isError);
				return;
			case "ImageView":
				f.call(id, "Read", { file_path: filePath(it.path) }, at);
				f.result(id, "", false);
				return;
			case "Extension": {
				const kind = String(it.kind || "");
				if (kind.startsWith("image_gen.")) {
					f.call(id, "image_gen", { prompt: String(it.revisedPrompt || it.prompt || "").slice(0, 300) }, at);
					f.result(id, typeof it.savedPath === "string" ? it.savedPath : "", it.status === "failed" || !!it.failure);
				} else if (kind.startsWith("web.")) {
					const a: Rec = it.action && typeof it.action === "object" ? it.action : {};
					if (a.url) f.call(id, "WebFetch", { url: a.url }, at);
					else f.call(id, "WebSearch", { query: it.query || a.query || (Array.isArray(a.queries) ? a.queries[0] : "") || "" }, at);
					const found = (Array.isArray(it.results) ? it.results : []).filter((x: unknown) => x && typeof x === "object") as Rec[];
					f.result(id, found.slice(0, 6).map((x) => (x.title || "") + (x.url ? ` · ${x.url}` : "")).join("\n"), it.status === "failed");
				}
				return;
			}
			default:
				return;
		}
	}
}

/** The first thing the person typed, found in the head of a thread too long to read whole. */
export function codexFirstPrompt(text: string): string | undefined {
	for (const line of text.split("\n")) {
		if (!line.includes('"user_message"') && !line.includes('"UserMessage"')) continue;
		let j: Rec;
		try {
			j = JSON.parse(line);
		} catch {
			continue;
		}
		const p = j?.payload ?? {};
		const t = p.type === "user_message" ? typedText(p.message) : p.type === "item_completed" && p.item?.type === "UserMessage" ? typedText(partsText(p.item.content)) : "";
		if (t) return t;
	}
	return undefined;
}

/**
 * New records of one thread, translated. A plain file is followed like a Claude transcript (read
 * from its tail at first); a compressed one is read whole, again only if it changes.
 */
export class CodexThreadReader {
	readonly translator: CodexTranslator;
	private tail: JsonlTail | undefined;
	private zstSig = "";

	constructor(
		readonly file: RolloutFile,
		head: CodexHead,
	) {
		this.translator = new CodexTranslator(head.cwd, head.born);
		if (!file.zst) this.tail = new JsonlTail(file.path);
	}

	/** Byte offset the first read began at: more than 0 when the head of a long thread was skipped. */
	get startOffset(): number {
		return this.tail?.startOffset ?? 0;
	}

	async read(): Promise<Rec[]> {
		let raw: unknown[];
		if (this.tail) raw = await this.tail.read();
		else {
			let sig: string;
			try {
				const st = await fsp.stat(this.file.path);
				sig = `${st.mtimeMs}:${st.size}`;
			} catch (e) {
				if (isMissing(e)) return [];
				throw e;
			}
			if (sig === this.zstSig) return [];
			raw = await readZstRecords(this.file.path);
			this.zstSig = sig;
		}
		const out: Rec[] = [];
		for (const r of raw) out.push(...this.translator.translate(r as Rec));
		return out;
	}
}

/** How a Codex sub-agent thread is introduced: its role, its task (or nickname), and its parent. */
export function codexMeta(thread: CodexThread): SubagentMeta {
	return { agentType: thread.type, description: thread.name || thread.type || "Sub-agent", parentId: thread.parentId };
}
