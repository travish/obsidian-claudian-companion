import { posix, win32 } from "path";
import { WINDOWS_PATH, vaultRelative } from "../data/paths";
import type { ReplayEntry } from "../data/replay";
import { resultText, userPromptText } from "../data/transcript";
import { MAIN_AGENT, Provider, SessionModel } from "../data/types";
import { duration, tokens } from "../ui/format";

type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The recap's part of a note: re-saving replaces what is between these, and keeps the rest. */
export const RECAP_START = "<!-- claudian-companion:recap -->";
export const RECAP_END = "<!-- /claudian-companion:recap -->";

/** Tools that read or change a file, and the input naming it. */
const READ_TOOLS = new Set(["Read"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const PROMPT_CHARS = 2000;
const ERROR_CHARS = 200;
const MAX_ERRORS = 50;

export interface RecapFile {
	/** Absolute path, as the transcript names it (relative ones resolved against the session's folder). */
	path: string;
	reads: number;
	/** Successful writes and edits. */
	edits: number;
}

export interface RecapData {
	title: string;
	sessionId: string;
	/** Which agent ran the session. */
	provider: Provider;
	project?: string;
	/** Clock time of the first and last record. */
	start: number;
	end: number;
	/** Models that answered, without the `claude-` prefix, in the order they first did. */
	models: string[];
	outputTokens: number;
	costUSD?: number;
	/** What the person typed (main agent only, harness text left out). */
	prompts: { t: number; text: string }[];
	/** Files read or edited, in the order first touched. */
	files: RecapFile[];
	/** Calls and failures per tool, by tool name. */
	tools: Map<string, { calls: number; failed: number }>;
	errors: { t: number; tool: string; text: string }[];
	/** The lead's last TodoWrite list. */
	todos?: { content: string; status: string }[];
	plan?: string;
	/** Sub-agents, in the order they started. */
	agents: { name: string; type?: string; model?: string; outputTokens: number; failed: number; finished: boolean }[];
}

/**
 * Gather a recap from a session's whole timeline (every record, so nothing the live model has let go
 * of is missed) and the model rebuilt from it (tokens, agents, plan).
 */
export function collectRecap(entries: readonly ReplayEntry[], model: SessionModel, title: string): RecapData {
	// The file each call names, resolved when it was made (its record's cwd), for its result.
	const calls = new Map<string, { name: string; input: Rec; agentId: string; file?: string }>();
	const files = new Map<string, RecapFile>();
	const tools = new Map<string, { calls: number; failed: number }>();
	const prompts: RecapData["prompts"] = [];
	const errors: RecapData["errors"] = [];
	const models: string[] = [];
	let todos: RecapData["todos"];
	const done = new Set<string>();

	const fileOf = (path: string | undefined): RecapFile | undefined => {
		if (!path) return undefined;
		const key = fileKey(path);
		let f = files.get(key);
		if (!f) files.set(key, (f = { path, reads: 0, edits: 0 }));
		return f;
	};

	for (const e of entries) {
		const rec = e.rec;
		const content = rec?.message?.content;
		// Sidechain records in the main file are a sub-agent's, not the lead's.
		const lead = e.agentId === MAIN_AGENT && rec?.isSidechain !== true;
		if (rec?.type === "assistant") {
			const m = rec.message?.model;
			if (typeof m === "string" && m && !m.startsWith("<")) {
				const short = m.replace(/^claude-/, "");
				if (!models.includes(short)) models.push(short);
			}
			if (!Array.isArray(content)) continue;
			for (const b of content as Rec[]) {
				if (b?.type !== "tool_use" || typeof b.id !== "string" || calls.has(b.id)) continue;
				const name = String(b.name ?? "tool");
				const input: Rec = b.input && typeof b.input === "object" ? b.input : {};
				const file = resolvePath(input, typeof rec.cwd === "string" && rec.cwd ? rec.cwd : model.cwd);
				calls.set(b.id, { name, input, agentId: e.agentId, file });
				const tally = tools.get(name) ?? { calls: 0, failed: 0 };
				tally.calls++;
				tools.set(name, tally);
				if (name === "TodoWrite" && lead && Array.isArray(input.todos)) {
					todos = (input.todos as Rec[])
						.filter((t) => typeof t?.content === "string" && t.content.trim())
						.map((t) => ({ content: String(t.content), status: String(t.status ?? "pending") }));
				}
			}
		} else if (rec?.type === "user") {
			if (lead) {
				const text = userPromptText(rec);
				if (text?.trim()) prompts.push({ t: e.t, text: text.trim() });
			}
			if (!Array.isArray(content)) continue;
			for (const b of content as Rec[]) {
				if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string" || done.has(b.tool_use_id)) continue;
				const call = calls.get(b.tool_use_id);
				if (!call) continue;
				done.add(b.tool_use_id);
				if (b.is_error) {
					tools.get(call.name)!.failed++;
					const first = errorLine(resultText(b.content));
					errors.push({ t: e.t, tool: call.name, text: first.length > ERROR_CHARS ? first.slice(0, ERROR_CHARS) + "…" : first });
				} else if (EDIT_TOOLS.has(call.name) || READ_TOOLS.has(call.name)) {
					// Only calls that succeeded: a failed Read read nothing, a failed edit changed nothing.
					const f = fileOf(call.file);
					if (f) f[EDIT_TOOLS.has(call.name) ? "edits" : "reads"]++;
				}
			}
		}
	}

	const subs = [...model.agents.values()].filter((a) => !a.isMain).sort((a, b) => a.firstActivity - b.firstActivity);
	let outputTokens = 0;
	for (const a of model.agents.values()) outputTokens += a.outputTokens;
	return {
		title,
		sessionId: model.id,
		provider: model.provider ?? "claude",
		project: model.cwd,
		start: entries.length ? entries[0].t : model.lastActivity,
		end: entries.length ? entries[entries.length - 1].t : model.lastActivity,
		models,
		outputTokens,
		costUSD: model.costUSD,
		prompts,
		files: [...files.values()],
		tools,
		errors,
		todos,
		plan: model.plan?.text?.trim() || undefined,
		agents: subs.map((a) => ({
			name: a.name,
			type: a.type,
			model: a.model?.replace(/^claude-/, ""),
			outputTokens: a.outputTokens,
			failed: a.failedTools,
			finished: a.finished,
		})),
	};
}

/** The file a call names, made absolute against `cwd` (the folder it ran in) when it is relative. */
function resolvePath(input: Rec, cwd: string | undefined): string | undefined {
	const raw = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : undefined;
	if (!raw?.trim()) return undefined;
	// Normalized, so `a/../b.md` and `b.md` are one file, and a `..` can't hide that a path leaves the vault.
	if (WINDOWS_PATH.test(raw)) return win32.normalize(raw);
	if (raw.startsWith("/")) return posix.normalize(raw);
	if (!cwd) return raw;
	return WINDOWS_PATH.test(cwd) ? win32.join(cwd, raw) : posix.join(cwd, raw);
}

/** One key per file: Windows paths ignore case and separator, others are case-sensitive. */
function fileKey(path: string): string {
	return WINDOWS_PATH.test(path) ? path.replace(/\//g, "\\").toLowerCase() : path;
}

/** An error's first line; for a shell's bare "Exit code N", the first line of output after it too. */
function errorLine(text: string): string {
	const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
	const first = lines[0] ?? "";
	return /^Exit code \d+$/.test(first) && lines[1] ? `${first}: ${lines[1]}` : first;
}

/** How the recap names files: a wikilink for a file in the vault, else the path. */
export interface RecapLinker {
	/** Markdown for the note's body. */
	body(path: string): string;
	/** A value for the `files` property. */
	property(path: string): string;
}

/** Characters a wikilink target can't hold. */
const LINK_UNSAFE = /[[\]|#^]/;

/**
 * Links for files in the vault at `vaultBase`. `inVault` says whether Obsidian has the file (a hidden
 * folder, or a file deleted since, isn't): only those are linked, so no link points nowhere.
 */
export function vaultLinker(vaultBase: string, inVault: (rel: string) => boolean = () => true): RecapLinker {
	const target = (path: string) => {
		const rel = vaultRelative(path, vaultBase);
		if (!rel || LINK_UNSAFE.test(rel) || rel.split("/").includes("..") || !inVault(rel)) return undefined;
		// Notes are linked without their extension, other files with it.
		return { link: rel.replace(/\.md$/i, ""), name: rel.replace(/^.*\//, "").replace(/\.md$/i, "") };
	};
	return {
		body: (path) => {
			const t = target(path);
			return t ? `[[${t.link}|${t.name}]]` : code(path);
		},
		property: (path) => {
			const t = target(path);
			return t ? `[[${t.link}]]` : path;
		},
	};
}

/**
 * Inline code that survives backticks in the text. A leading `=` or `$=` gets a zero-width space,
 * so Dataview doesn't run transcript text as an inline query.
 */
function code(raw: string): string {
	const text = /^\$?=/.test(raw) ? "\u200b" + raw : raw;
	const ticks = text.match(/`+/g)?.reduce((n, s) => Math.max(n, s.length), 0) ?? 0;
	const fence = "`".repeat(ticks + 1);
	return ticks ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/**
 * `text` as a fenced code block in `lang`, shown but never rendered: nothing in it can embed, load,
 * link or run. The fence is longer than any backtick run in the text, so the text can't close it.
 */
function fenced(text: string, lang: string): string {
	const ticks = text.match(/`+/g)?.reduce((n, s) => Math.max(n, s.length), 0) ?? 0;
	const fence = "`".repeat(Math.max(3, ticks + 1));
	return `${fence}${lang}\n${text.replace(/\s+$/, "")}\n${fence}`;
}

/** Local date and time, as Obsidian's date-time properties take it: `2026-12-19T10:02:03`. */
export function localDateTime(t: number): string {
	const d = new Date(t);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function when(t: number): string {
	return localDateTime(t).replace("T", " ").slice(0, 16);
}

/** Frontmatter properties, Bases-friendly: dates as local date-times, numbers as numbers, lists as lists. */
export function recapProperties(d: RecapData, links: RecapLinker): Record<string, unknown> {
	const props: Record<string, unknown> = {
		type: "claude-recap",
		title: d.title,
		session_id: d.sessionId,
		provider: d.provider,
	};
	if (d.project) props.project = d.project;
	props.started = localDateTime(d.start);
	props.ended = localDateTime(d.end);
	props.duration_minutes = Math.round((d.end - d.start) / 60_000);
	if (d.costUSD !== undefined) props.cost = Math.round(d.costUSD * 100) / 100;
	props.output_tokens = d.outputTokens;
	props.models = d.models;
	props.agents = d.agents.map((a) => a.name);
	props.prompts = d.prompts.length;
	props.errors = d.errors.length;
	props.files = d.files.map((f) => links.property(f.path));
	// Property values are transcript text too.
	const inert = (v: unknown): unknown => (typeof v === "string" ? guard(v) : Array.isArray(v) ? v.map(inert) : v);
	for (const k of Object.keys(props)) props[k] = inert(props[k]);
	return props;
}

/**
 * Code block languages that run code when a note is read: Dataview's, every Datacore one
 * (`datacore`, `datacorejs`, `datacorejsx`, `datacorets`, `datacoretsx`…) and JS Engine's. Matched
 * wherever the fence is (after a quote marker, in a list, mid-line): only the language is changed.
 */
const LIVE_FENCES = /((?:`{3,}|~{3,})[ \t]*)(dataview|datacore|js-engine)/gi;

/**
 * Where the text of a code element can begin: just after backticks (a code span or fence, maybe
 * over quoted lines), or at the start of a line, after indentation, quote or list markers (a fenced
 * or indented block's first line). A `=` or `$=` there is how Dataview recognizes a query.
 */
const QUERY_START = /(`+[\s>]*|^(?:[ \t>]|(?:[-*+]|\d+[.)])[ \t])*)(\$?=)/gm;

/**
 * Make transcript text inert, with zero-width spaces (invisible, and kept out of what you'd copy
 * from ordinary prose and code, which `=` mid-line never touches):
 * - it can't close the recap block early (a prompt quoting this plugin's own markers);
 * - Templater commands it quotes (`<% … %>`) can't run if Templater processes the note;
 * - Dataview queries can't run, whatever code element holds the text: a `=` or `$=` where a code
 *   element's text could begin (QUERY_START), so this holds also when a template supplies the
 *   backticks (`` `{{title}}` ``); code blocks in languages that run code; and raw `<code>` tags.
 */
export function guard(text: string): string {
	return text
		.replace(/<!--\s*\/?claudian-companion:recap\s*-->/g, (m) => m.replace("<!--", "<!\u200b--"))
		.replace(/<%/g, "<\u200b%")
		.replace(QUERY_START, "$1\u200b$2")
		.replace(LIVE_FENCES, "$1\u200b$2")
		.replace(/<(code)\b/gi, "<\u200b$1");
}

function quote(text: string): string {
	return text
		.split("\n")
		.map((l) => (l ? `> ${l}` : ">"))
		.join("\n");
}

/** One table cell: no pipes or line breaks. */
function cell(text: string): string {
	return text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

/** The recap's Markdown, between RECAP_START and RECAP_END. */
export function recapMarkdown(d: RecapData, links: RecapLinker): string {
	// Times of day, with the date when the session ran over more than one day.
	const oneDay = when(d.start).slice(0, 10) === when(d.end).slice(0, 10);
	const time = (t: number) => (oneDay ? when(t).slice(11) : when(t));
	const out: string[] = [RECAP_START, `# ${d.title}`, ""];
	out.push("| | |", "|---|---|");
	out.push(`| Started | ${when(d.start)} |`, `| Ended | ${when(d.end)} |`, `| Duration | ${duration(d.end - d.start)} |`);
	if (d.project) out.push(`| Project | ${cell(code(d.project))} |`);
	if (d.models.length) out.push(`| Models | ${cell(d.models.join(", "))} |`);
	out.push(`| Agents | Lead${d.agents.length ? ` and ${d.agents.length} sub-agent${d.agents.length > 1 ? "s" : ""}` : ""} |`);
	out.push(`| Output tokens | ${tokens(d.outputTokens)} |`);
	if (d.costUSD !== undefined) out.push(`| Cost | $${d.costUSD.toFixed(2)} |`);

	if (d.prompts.length) {
		out.push("", "## Prompts");
		d.prompts.forEach((p, i) => {
			const text = p.text.length > PROMPT_CHARS ? p.text.slice(0, PROMPT_CHARS) + "…" : p.text;
			out.push("", `**${i + 1}.** ${time(p.t)}`, fenced(text, "text"));
		});
	}

	const edited = d.files.filter((f) => f.edits > 0);
	const read = d.files.filter((f) => f.edits === 0 && f.reads > 0);
	if (edited.length || read.length) {
		out.push("", "## Files");
		if (edited.length) {
			out.push("", "### Changed");
			for (const f of edited) out.push(`- ${links.body(f.path)} · ${f.edits} change${f.edits > 1 ? "s" : ""}`);
		}
		if (read.length) {
			out.push("", "### Read");
			for (const f of read) out.push(`- ${links.body(f.path)}`);
		}
	}

	if (d.tools.size) {
		out.push("", "## Tools", "", "| Tool | Calls | Failed |", "|---|---:|---:|");
		const rows = [...d.tools.entries()].sort((a, b) => b[1].calls - a[1].calls || a[0].localeCompare(b[0]));
		for (const [name, t] of rows) out.push(`| ${cell(name)} | ${t.calls} | ${t.failed || ""} |`);
	}

	if (d.errors.length) {
		out.push("", "## Errors", "");
		for (const e of d.errors.slice(0, MAX_ERRORS)) out.push(`- ${time(e.t)} · ${e.tool}${e.text ? `: ${code(e.text)}` : ""}`);
		if (d.errors.length > MAX_ERRORS) out.push(`- …and ${d.errors.length - MAX_ERRORS} more`);
	}

	if (d.todos?.length) {
		out.push("", "## To-dos", "");
		for (const t of d.todos) {
			const box = t.status === "completed" ? "x" : " ";
			out.push(`- [${box}] ${code(t.content.replace(/\s*\n\s*/g, " "))}${t.status === "in_progress" ? " *(in progress)*" : ""}`);
		}
	}

	if (d.agents.length) {
		out.push("", "## Sub-agents", "");
		for (const a of d.agents) {
			const bits = [a.type, a.model, `${tokens(a.outputTokens)} tokens`, a.failed ? `${a.failed} failed call${a.failed > 1 ? "s" : ""}` : "", a.finished ? "" : "unfinished"];
			out.push(`- ${code(a.name.replace(/\s*\n\s*/g, " "))} · ${bits.filter(Boolean).join(" · ")}`);
		}
	}

	if (d.plan) out.push("", "## Plan", "", "> [!abstract]- Plan", quote(fenced(d.plan, "markdown")));
	return `${RECAP_START}\n${guard(out.slice(1).join("\n"))}\n\n${RECAP_END}`;
}

/**
 * Where the recap block is: the first end marker, paired with the nearest start marker before it.
 * Markers count only on a line of their own, not indented as code (4 spaces or a tab), and outside
 * fenced code, also fences inside lists and quotes. So an example in your text is left alone, and a
 * start whose end was deleted is skipped rather than paired with a later end. Offsets are of the
 * start line's first character and just past the end marker.
 */
function findRecapBlock(content: string): { from: number; to: number } | undefined {
	let fence: string | undefined;
	// A fence opened inside a quote ends with the quote, closed or not (as Markdown renders it).
	let fenceQuoted = false;
	let start: number | undefined;
	let offset = 0;
	for (const line of content.split("\n")) {
		const here = offset;
		offset += line.length + 1;
		const trimmed = line.trim();
		// Fences are looked for past any quote and list markers, so `- ```markdown` opens one too.
		const inner = trimmed.replace(/^(?:(?:>|[-*+]|\d+[.)])[ \t]*)+/, "");
		// An opening fence: backticks can't be followed by more backticks on the line (```x``` is a
		// code span, not a fence); a closing one is the fence characters alone.
		const f = /^(`{3,})[^`]*$|^(~{3,})/.exec(inner);
		const run = f?.[1] ?? f?.[2];
		if (fence && fenceQuoted && !trimmed.startsWith(">")) fence = undefined;
		if (run && !fence) {
			fence = run;
			fenceQuoted = trimmed.startsWith(">");
			continue;
		}
		if (fence) {
			if (run && run[0] === fence[0] && run.length >= fence.length && inner === run) fence = undefined;
			continue;
		}
		// Indented code (4 spaces or a tab): an example, not a marker.
		if (/^( {4}|[ ]{0,3}\t)/.test(line)) continue;
		if (trimmed === RECAP_START) start = here;
		else if (trimmed === RECAP_END && start !== undefined) return { from: start, to: here + line.indexOf(RECAP_END) + RECAP_END.length };
	}
	return undefined;
}

/**
 * The `session_id` in a note's frontmatter as written (not as cached), or undefined. The frontmatter
 * is parsed as YAML with `parse` (Obsidian's `parseYaml`), so any valid style is read: quoted keys
 * and values, block scalars, comments. Frontmatter that doesn't parse, or isn't a mapping, has none.
 */
export function noteSessionId(content: string, parse: (yaml: string) => unknown): string | undefined {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content)?.[1];
	if (fm === undefined) return undefined;
	let data: unknown;
	try {
		data = parse(fm);
	} catch {
		return undefined;
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const id = (data as Record<string, unknown>).session_id;
	// An id of digits alone reads as a number.
	const text = typeof id === "string" ? id : typeof id === "number" && Number.isFinite(id) ? String(id) : undefined;
	return text?.trim() || undefined;
}

/** `content` with its recap block replaced by `block`; with no whole block, the recap is added at the end. */
export function mergeRecap(content: string, block: string): string {
	const found = findRecapBlock(content);
	if (found) return content.slice(0, found.from) + block + content.slice(found.to);
	return content.replace(/\s*$/, "") + (content.trim() ? "\n\n" : "") + block + "\n";
}

/**
 * A new note from a template: `{{recap}}` is replaced by the recap (added at the end when missing),
 * and other `{{name}}` or `{{name:format}}` placeholders by `value(name, format)`, as core Templates
 * does for `{{title}}`, `{{date}}` and `{{time}}`. A placeholder `value` doesn't know is left as it is.
 */
export function fillTemplate(template: string, value: (name: string, format?: string) => string | undefined, block: string): string {
	let hasRecap = false;
	const filled = template.replace(/{{\s*([a-z_]+)\s*(?::([^}]*))?}}/gi, (m, key: string, format: string | undefined, at: number, all: string) => {
		const k = key.toLowerCase();
		if (k === "recap") {
			hasRecap = true;
			// The markers must stand on lines of their own to be found again: break the line around it.
			const before = at > 0 && all[at - 1] !== "\n" ? "\n" : "";
			const after = at + m.length < all.length && all[at + m.length] !== "\n" && all[at + m.length] !== "\r" ? "\n" : "";
			return before + block + after;
		}
		return value(k, format?.trim() || undefined) ?? m;
	});
	return hasRecap ? filled : mergeRecap(filled, block);
}
