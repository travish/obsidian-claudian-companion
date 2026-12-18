import { promises as fsp } from "fs";
import { basename, join, resolve, sep } from "path";
import { isMissing } from "./paths";
import { SessionModel } from "./types";

type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Characters kept of plan text from the transcript, and bytes read of a plan file. */
export const PLAN_CHARS = 200_000;

/** Plan-mode attachments that name the plan file (plan_file_reference also carries its text). */
const PLAN_ATTACHMENTS = new Set(["plan_mode", "plan_mode_exit", "plan_mode_reentry", "plan_file_reference"]);

/** A file in Claude Code's plans folder (any Claude folder): `…/.claude/plans/<name>.md`. */
export function looksLikePlanFile(path: unknown): path is string {
	return typeof path === "string" && /[\\/]plans[\\/][^\\/]+\.md$/i.test(path);
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v : undefined;
}

/** Record what the transcript says about the plan. Later news replaces earlier. */
export function notePlan(model: SessionModel, t: number, change: { text?: unknown; path?: unknown; approved?: boolean }): void {
	const text = str(change.text);
	const path = looksLikePlanFile(change.path) ? change.path : undefined;
	if (!text && !path && change.approved === undefined) return;
	const plan = (model.plan ??= { t });
	if (t >= plan.t) plan.t = t;
	if (text) plan.text = text.length > PLAN_CHARS ? text.slice(0, PLAN_CHARS) + "\n…" : text;
	if (path) plan.path = path;
	if (change.approved !== undefined) plan.approved = change.approved;
}

/** Plan news in an attachment record (main agent only). */
export function planFromAttachment(model: SessionModel, att: Rec | undefined, t: number): void {
	if (!att || !PLAN_ATTACHMENTS.has(att.type)) return;
	notePlan(model, t, { path: att.planFilePath, text: att.type === "plan_file_reference" ? att.planContent : undefined });
}

/** Plan news in a main-agent tool call: ExitPlanMode's input, or a Write or Edit of the plan file. */
export function planFromToolUse(model: SessionModel, name: string, input: Rec, t: number): void {
	if (name === "ExitPlanMode") notePlan(model, t, { text: input.plan, path: input.planFilePath });
	else if ((name === "Write" || name === "Edit" || name === "MultiEdit") && looksLikePlanFile(input.file_path)) {
		// An Edit's result is only in the file; the view reads it from there.
		notePlan(model, t, { path: input.file_path, text: name === "Write" ? input.content : undefined });
	}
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
export function safeFileName(name: string, max = 80): string {
	const clean = name
		.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\.+/, "")
		.slice(0, max)
		.trim();
	return clean || "Plan";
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
	if (meta.planFile) lines.push(`plan-file: ${q(basename(meta.planFile))}`);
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
			const st = await fsp.stat(path);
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
			const st = await fsp.stat(this.path);
			if (!st.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOTFILE" });
			if (st.mtimeMs !== this.mtimeMs || this.text === undefined) {
				const fh = await fsp.open(this.path, "r");
				try {
					const buf = Buffer.alloc(Math.min(st.size, PLAN_CHARS * 4));
					const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
					const text = buf.subarray(0, bytesRead).toString("utf8");
					if (text !== this.text) {
						this.text = text;
						this.version++;
					}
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
