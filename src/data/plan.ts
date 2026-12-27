import { promises as fsp } from "fs";
import { join, resolve, sep } from "path";
import { isMissing } from "./paths";
import { SessionModel } from "./types";

import { Rec } from "./json";

/** Characters kept of plan text from the transcript, and bytes read of a plan file. */
export const PLAN_CHARS = 200_000;

/** Plan-mode attachments that name the plan file (plan_file_reference also carries its text). */
const PLAN_ATTACHMENTS = new Set(["plan_mode", "plan_mode_exit", "plan_mode_reentry", "plan_file_reference"]);

/** A Markdown file in a `plans` folder: how Claude's own records name plan files. */
export function looksLikePlanFile(path: unknown): path is string {
	return typeof path === "string" && /[\\/]plans[\\/][^\\/]+\.md$/i.test(path);
}

/** A file in a Claude folder's plans folder (e.g. `~/.claude/plans/<name>.md`), for paths the agent chose itself. */
export function inClaudePlans(path: unknown): path is string {
	return typeof path === "string" && /[\\/]\.claude[^\\/]*[\\/]plans[\\/][^\\/]+\.md$/i.test(path);
}

/** Same file path: separators either way; case ignored only where the system ignores it (Windows). */
function samePath(a: string, b: string): boolean {
	const norm = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/").toLowerCase() : p);
	return norm(a) === norm(b);
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v : undefined;
}

export interface PlanChange {
	text?: unknown;
	path?: unknown;
	/** ExitPlanMode's result: accepted or rejected. */
	approved?: boolean;
	/** The plan is being drafted again (written, edited, resubmitted): it isn't approved until accepted. */
	draft?: boolean;
	/** The file's whole content after a write or edit: kept even when blank (the plan was emptied). */
	exact?: boolean;
}

/**
 * Record what the transcript says about the plan. Later news replaces earlier; older news (a record
 * replayed after the transcript was re-read) is ignored.
 */
export function notePlan(model: SessionModel, t: number, change: PlanChange): void {
	const text = str(change.text);
	const path = looksLikePlanFile(change.path) ? change.path : undefined;
	// A draft signal alone only clears an approval: it doesn't make a plan.
	if (!text && !path && change.approved === undefined && !(change.draft && model.plan)) return;
	if (model.plan && t < model.plan.t) return;
	const plan = (model.plan ??= { t });
	plan.t = t;
	if (path && plan.path && !samePath(path, plan.path)) {
		// Another plan file: what we knew belonged to the old one.
		plan.text = undefined;
		plan.approved = undefined;
	}
	const set = text ?? (change.exact && typeof change.text === "string" ? change.text : undefined);
	if (set !== undefined) plan.text = set.length > PLAN_CHARS ? set.slice(0, PLAN_CHARS) + "\n…" : set;
	if (path) plan.path = path;
	if (change.draft) plan.approved = undefined;
	if (change.approved !== undefined) plan.approved = change.approved;
}

/** Plan news in an attachment record (main agent only; sub-agents' plan attachments are skipped). */
export function planFromAttachment(model: SessionModel, att: Rec | undefined, t: number): void {
	if (!att || typeof att.type !== "string" || !PLAN_ATTACHMENTS.has(att.type) || att.isSubAgent === true) return;
	notePlan(model, t, {
		path: att.planFilePath,
		text: att.type === "plan_file_reference" ? att.planContent : undefined,
		// Entering plan mode (again) starts a new draft.
		draft: att.type === "plan_mode" || att.type === "plan_mode_reentry",
	});
}

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

/** Whether a Write or Edit is of the plan file: the known one, or a file in a Claude folder's plans (not a project's own plans/). */
function planFileOf(model: SessionModel, input: Rec): { path: string; known: boolean } | undefined {
	const path = input.file_path;
	if (typeof path !== "string") return undefined;
	const known = !!model.plan?.path && samePath(path, model.plan.path);
	return known || inClaudePlans(path) ? { path, known } : undefined;
}

/**
 * Plan news in a main-agent tool call: ExitPlanMode's input, or a Write or Edit of the plan file.
 * A write or edit only marks the plan as being drafted here: its text changes once it succeeds (planFromFileResult).
 */
export function planFromToolUse(model: SessionModel, name: string, input: Rec, t: number): void {
	if (name === "ExitPlanMode") notePlan(model, t, { text: input.plan, path: input.planFilePath, draft: true });
	else if (FILE_TOOLS.has(name)) {
		const file = planFileOf(model, input);
		if (file) notePlan(model, t, { path: file.path, draft: true });
	}
}

/**
 * A successful Write or Edit of the plan file: its new text. An edit is applied to the plan text we
 * have, so a replay (which can't read the file as it was then) shows the edited plan; the live view
 * reads the file itself. A failed call changed nothing.
 */
export function planFromFileResult(model: SessionModel, name: string, input: Rec, isError: boolean, t: number): void {
	if (isError || !FILE_TOOLS.has(name)) return;
	const file = planFileOf(model, input);
	if (!file) return;
	const text =
		name === "Write"
			? input.content
			: file.known && typeof model.plan?.text === "string"
				? applyPlanEdits(model.plan.text, name === "Edit" ? [input] : input.edits)
				: undefined;
	notePlan(model, t, { path: file.path, text, exact: typeof text === "string" });
}

/**
 * Apply Edit / MultiEdit inputs (`old_string`, `new_string`, `replace_all`) to `text`, by Claude
 * Code's rules: each old string must be found, and be unique unless `replace_all` is set. Returns
 * undefined when an edit doesn't apply, since Claude Code would have rejected it too.
 */
export function applyPlanEdits(text: string, edits: unknown): string | undefined {
	if (!Array.isArray(edits) || edits.length === 0) return undefined;
	let out = text;
	for (const e of edits as Rec[]) {
		const from = e?.old_string;
		const to = e?.new_string;
		if (typeof from !== "string" || !from || typeof to !== "string") return undefined;
		const first = out.indexOf(from);
		if (first < 0) return undefined;
		if (e.replace_all === true) out = out.split(from).join(to);
		else if (out.indexOf(from, first + from.length) >= 0) return undefined;
		else out = out.slice(0, first) + to + out.slice(first + from.length);
	}
	return out;
}

/** Plan news in ExitPlanMode's result: the plan as approved, and its file. */
export function planFromResult(model: SessionModel, extra: Rec | undefined, isError: boolean, t: number): void {
	notePlan(model, t, { text: extra?.plan, path: extra?.filePath, approved: !isError });
}

/** The plan's title: its first heading without a "Plan:" prefix, else `fallback`. */
export function planTitle(text: string, fallback: string): string {
	const m = /^#{1,3}\s+(.+?)\s*#*\s*$/m.exec(text);
	const title = m ? m[1].replace(/^plan\s*[:—–-]\s*/i, "").trim() : "";
	return title || fallback;
}

/** A file name Obsidian accepts on every system: no path, link or reserved characters. */
/**
 * The plan-folder setting as a vault-relative folder path ("" for the vault's top folder),
 * or undefined if it would point outside the vault: a `..` segment, a drive letter, or a
 * UNC path. Leading and trailing slashes are dropped, since "/" means the vault's top.
 */
export function vaultFolder(raw: string): string | undefined {
	const value = raw.trim().replace(/\\/g, "/");
	if (value.startsWith("//")) return undefined;
	const parts = value.split("/").map((p) => p.trim()).filter((p) => p !== "" && p !== ".");
	if (parts.some((p) => p === "..")) return undefined;
	// Checked after cleaning, so "./C:/x" and "/C:/x" can't slip a drive letter through.
	if (parts.length > 0 && /^[A-Za-z]:/.test(parts[0])) return undefined;
	return parts.join("/");
}

/**
 * A note name from a title (a session's or a plan's): characters file systems and links reject are
 * replaced, and so is anything that could carry code into a template that uses the name.
 * Backticks become spaces, and a leading `=` or `$=` is dropped. A template that puts `tp.file.title` in
 * a code span would otherwise turn a title like "$=dv.paragraph(42)" into a Dataview query.
 */
export function safeFileName(name: string, max = 80, fallback = "Plan"): string {
	let clean = name
		// Invisible characters (zero-width spaces and joiners, direction marks, byte-order marks).
		.replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
		// eslint-disable-next-line no-control-regex -- control characters are among those removed
		.replace(/[\\/:*?"<>|#^[\]`\u0000-\u001f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		// Leading dots hide a file; a leading query sign, also after dots or another sign, is dropped too.
		.replace(/^(?:[.\s]|\$?=)+/, "")
		.slice(0, max)
		// Windows drops trailing dots and spaces.
		.replace(/[. ]+$/, "");
	// Windows reserves device names, also with an extension ("AUX", "nul.md").
	if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean)) clean = `${fallback} ${clean}`;
	return clean || fallback;
}

/** Paths already used in a folder listing (files and folders), lowercased: either kind blocks a new note's name. */
export function occupiedPaths(listed: { files: string[]; folders: string[] }): Set<string> {
	return new Set([...listed.files, ...listed.folders].map((p) => p.toLowerCase()));
}

/** `folder/name.md`, or `folder/name 2.md`… when taken. */
export function uniqueNotePath(folder: string, name: string, taken: (path: string) => boolean): string {
	const dir = folder.replace(/^\/+|\/+$/g, "");
	const at = (suffix: string) => (dir ? `${dir}/` : "") + `${name}${suffix}.md`;
	if (!taken(at(""))) return at("");
	for (let i = 2; ; i++) if (!taken(at(` ${i}`))) return at(` ${i}`);
}

export interface PlanNoteMeta {
	title: string;
	sessionId: string;
	/** When the plan was last changed. */
	updated: number;
	project?: string;
	approved?: boolean;
	planFile?: string;
}

/** The note: Bases-friendly frontmatter, then the plan. YAML strings are written JSON-quoted. */
export function planNote(text: string, meta: PlanNoteMeta): string {
	const q = (s: string) => JSON.stringify(s);
	const lines = [
		"---",
		`title: ${q(meta.title)}`,
		"type: claude-plan",
		`session: ${q(meta.sessionId)}`,
		`date: ${new Date(meta.updated).toISOString().slice(0, 10)}`,
		`updated: ${q(new Date(meta.updated).toISOString())}`,
	];
	if (meta.project) lines.push(`project: ${q(meta.project)}`);
	if (meta.approved !== undefined) lines.push(`approved: ${meta.approved}`);
	// Either separator, whatever the system: transcripts from Windows name files with backslashes.
	if (meta.planFile) lines.push(`plan-file: ${q(meta.planFile.replace(/^.*[\\/]/, ""))}`);
	lines.push("---");
	return lines.join("\n") + "\n\n" + text.replace(/^\s+/, "") + (text.endsWith("\n") ? "" : "\n");
}

/** Whether `path` is a Markdown file directly inside `dir` (so a transcript can't point the reader elsewhere). */
export function isInside(dir: string, path: string): boolean {
	const d = resolve(dir);
	const p = resolve(path);
	const win = process.platform === "win32";
	const parent = resolve(p, "..");
	const same = win ? parent.toLowerCase() === d.toLowerCase() : parent === d;
	return same && /\.md$/i.test(p) && !p.endsWith(sep);
}

/** The newest `<slug>-of-<sessionId>.md` in the plans folder, or undefined. */
export async function findPlanFile(plansDir: string, sessionId: string): Promise<string | undefined> {
	let names: string[];
	try {
		names = await fsp.readdir(plansDir);
	} catch (e) {
		if (isMissing(e)) return undefined;
		throw e;
	}
	const suffix = `-of-${sessionId}.md`.toLowerCase();
	let best: { path: string; mtime: number } | undefined;
	for (const n of names) {
		if (!n.toLowerCase().endsWith(suffix)) continue;
		const path = join(plansDir, n);
		try {
			// lstat: a link is skipped, so nothing outside the folder is read through one.
			const st = await fsp.lstat(path);
			if (st.isFile() && (!best || st.mtimeMs > best.mtime)) best = { path, mtime: st.mtimeMs };
		} catch {
			// gone since the listing
		}
	}
	return best?.path;
}

/** Reads a plan file, again only when it changes. Read-only. */
export class PlanFile {
	text?: string;
	mtimeMs = 0;
	error?: string;
	/** Bumped when the text changes. */
	version = 0;
	private reading?: Promise<boolean>;

	constructor(readonly path: string) {}

	/** Returns whether anything shown changed. Concurrent calls share one read. */
	read(): Promise<boolean> {
		this.reading ??= this.readOnce().finally(() => (this.reading = undefined));
		return this.reading;
	}

	private async readOnce(): Promise<boolean> {
		const before = `${this.version}:${this.error ?? ""}`;
		try {
			// lstat, not stat: a link in the plans folder could point anywhere.
			const st = await fsp.lstat(this.path);
			if (st.isSymbolicLink()) throw new Error("a link, not a file");
			if (!st.isFile()) throw new Error("not a file");
			if (st.mtimeMs !== this.mtimeMs || this.text === undefined) {
				const fh = await fsp.open(this.path, "r");
				try {
					// The path could have been swapped for a link between the check and the open.
					const opened = await fh.stat();
					if (opened.ino !== st.ino || opened.dev !== st.dev) throw new Error("the file changed while it was opened");
					const buf = Buffer.alloc(Math.min(st.size, PLAN_CHARS * 4));
					const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
					// A rewrite with the same text still counts: its time is shown and saved.
					this.text = buf.subarray(0, bytesRead).toString("utf8");
					this.version++;
				} finally {
					await fh.close();
				}
				this.mtimeMs = st.mtimeMs;
			}
			this.error = undefined;
		} catch (e) {
			if (this.text !== undefined) this.version++;
			this.text = undefined;
			this.mtimeMs = 0;
			this.error = isMissing(e) ? undefined : (e as Error).message;
		}
		return before !== `${this.version}:${this.error ?? ""}`;
	}
}

/** What the view keeps per session to show its plan file. */
export interface PlanLookup {
	/** The plans folder this was worked out for. */
	dir?: string;
	/** The file shown, if one could be read. */
	file?: PlanFile;
	/** Readers by path (the named file and the one found by session id). */
	files: Map<string, PlanFile>;
	/** The file found by session id, and when it was last looked for (-Infinity: never). */
	found?: string;
	searchedAt: number;
}

export function newPlanLookup(): PlanLookup {
	return { files: new Map(), searchedAt: -Infinity };
}

/**
 * Pick and read the plan file to show: the file the transcript names when it is in the plans folder
 * and readable, else the newest one named after the session (looked for again every `searchMs`).
 * Returns whether what is shown changed.
 */
export async function refreshPlanFile(st: PlanLookup, dir: string, sessionId: string, named: string | undefined, now: number, searchMs: number): Promise<boolean> {
	const shown = () => (st.file ? `${st.file.path}:${st.file.version}` : "");
	const before = shown();
	if (st.dir !== dir) {
		// The Claude folder changed: nothing found in the old one applies.
		st.dir = dir;
		st.file = undefined;
		st.files.clear();
		st.found = undefined;
		st.searchedAt = -Infinity;
	}
	const read = async (path: string) => {
		let f = st.files.get(path);
		if (!f) st.files.set(path, (f = new PlanFile(path)));
		await f.read();
		return f.text !== undefined ? f : undefined;
	};
	// Read the cleaned-up path that was checked: the raw one may go through a link and back with "..".
	const namedPath = named && isInside(dir, named) ? resolve(named) : undefined;
	let pick = namedPath ? await read(namedPath) : undefined;
	if (!pick) {
		if (now - st.searchedAt >= searchMs) {
			st.searchedAt = now;
			st.found = await findPlanFile(dir, sessionId);
		}
		if (st.found) pick = await read(st.found);
	}
	for (const p of st.files.keys()) if (p !== namedPath && p !== st.found) st.files.delete(p);
	st.file = pick;
	return shown() !== before;
}

/** What the plan section's look depends on; the view redraws when it changes. */
export function planViewKey(sessionId: string, open: boolean, file: PlanFile | undefined, plan: SessionModel["plan"], text: string): string {
	const source = file ? `f:${file.path}:${file.version}` : `t:${plan?.t}`;
	return `${sessionId}:${open}:${source}:${text.length}:${plan?.approved}`;
}
