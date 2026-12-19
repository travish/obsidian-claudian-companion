import { promises as fsp } from "fs";
import { join } from "path";
import { agentIdFromFile, isMissing, listFiles, readJson } from "./paths";
import { applyRecord, isAgentTool, linkSubagent, newSession, registerSubagent, SubagentMeta, userPromptText } from "./transcript";
import { classifyWithReason, ClassifyOptions, currentTool, indicators } from "./state";
import { MAIN_AGENT, SessionModel, SessionView, TextLimits } from "./types";

/**
 * Session replay (#8). The whole session (its main transcript and every sub-agent transcript) is
 * read once and merged into one timeline. The session at any point is rebuilt with `applyRecord`,
 * the same code that reads live sessions, starting from the nearest snapshot.
 */

/** Idle gaps longer than this are shortened to it, so playback doesn't sit through pauses. */
export const GAP_CAP_MS = 5_000;
/** A snapshot of the rebuilt session is kept every this many records, to make seeking back cheap. */
export const SNAPSHOT_EVERY = 500;
/** Sessions whose transcripts add up to more than this aren't replayed (they are held in memory). */
export const REPLAY_MAX_BYTES = 256 * 1024 * 1024;
/** Playback speeds offered, as multiples of the (gap-shortened) session time. */
export const REPLAY_SPEEDS = [1, 4, 16] as const;
/** Recent tool calls looked at for repeats, as the board's loop indicator does (see state.ts). */
const LOOP_WINDOW = 30;
const LOOP_REPEATS = 3;
/** Tools that legitimately repeat with the same input, as in the board's loop indicator. */
const LOOP_IGNORED = new Set(["TodoWrite", "TaskUpdate"]);

type Rec = Record<string, any>;

export interface ReplaySource {
	main: unknown[];
	subs: { agentId: string; meta?: SubagentMeta; records: unknown[] }[];
	/** Total size of the transcripts read. */
	bytes: number;
}

export interface ReplayEntry {
	rec: Rec;
	agentId: string;
	/** Clock time of the record (carried over from the record before when it has none). */
	t: number;
	/** Position on the timeline: session time with idle gaps shortened (see GAP_CAP_MS). */
	at: number;
}

export type MarkerKind = "prompt" | "spawn" | "error" | "loop";

export interface ReplayMarker {
	kind: MarkerKind;
	at: number;
	t: number;
	label: string;
}

export interface Timeline {
	entries: ReplayEntry[];
	markers: ReplayMarker[];
	/** Timeline length, in the same units as `at`. */
	duration: number;
	/** Clock time of the first and last record. */
	start: number;
	end: number;
	metas: Map<string, SubagentMeta | undefined>;
}

export class ReplayTooLarge extends Error {
	constructor(public readonly bytes: number) {
		super(`The session's transcripts are too large to replay (${Math.round(bytes / 1024 / 1024)} MB)`);
	}
}

/** Parse JSONL text: one record per line, skipping blank and corrupt lines. */
export function parseJsonl(text: string): unknown[] {
	const out: unknown[] = [];
	for (const line of text.split("\n")) {
		const t = line.trim();
		if (!t) continue;
		try {
			out.push(JSON.parse(t));
		} catch {
			/* corrupt line: skip */
		}
	}
	return out;
}

/**
 * Read a session's transcripts in full: the main file and the sub-agent files in
 * `<projectDir>/<sessionId>/subagents`, with their meta files. Throws `ReplayTooLarge` when they add
 * up to more than `maxBytes`. A missing main transcript reads as empty.
 */
export async function loadReplaySource(file: string, projectDir: string, sessionId: string, maxBytes = REPLAY_MAX_BYTES): Promise<ReplaySource> {
	let mainSize = 0;
	try {
		mainSize = (await fsp.stat(file)).size;
	} catch (e) {
		if (!isMissing(e)) throw e;
		return { main: [], subs: [], bytes: 0 };
	}
	const subFiles = (await listFiles(join(projectDir, sessionId, "subagents"), (n) => n.startsWith("agent-") && n.endsWith(".jsonl"))).sort((a, b) =>
		a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
	);
	const bytes = mainSize + subFiles.reduce((n, f) => n + f.size, 0);
	if (bytes > maxBytes) throw new ReplayTooLarge(bytes);
	const main = parseJsonl(await fsp.readFile(file, "utf8"));
	const subs: ReplaySource["subs"] = [];
	for (const f of subFiles) {
		let text: string;
		try {
			text = await fsp.readFile(f.path, "utf8");
		} catch (e) {
			if (isMissing(e)) continue; // deleted since the listing
			throw e;
		}
		const meta = await readJson<SubagentMeta>(f.path.replace(/\.jsonl$/, ".meta.json"));
		subs.push({ agentId: agentIdFromFile(f.path), meta, records: parseJsonl(text) });
	}
	return { main, subs, bytes };
}

function recTime(rec: Rec): number {
	const t = typeof rec?.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
	return Number.isFinite(t) ? t : 0;
}

/** Entries of one transcript, each with a clock time: records without one take the time of the record before (or after, at the start). */
function streamEntries(records: unknown[], agentId: string): ReplayEntry[] {
	const out: ReplayEntry[] = [];
	let last = 0;
	for (const r of records) {
		if (!r || typeof r !== "object") continue;
		const own = recTime(r as Rec);
		if (own) last = own;
		out.push({ rec: r as Rec, agentId, t: own || last, at: 0 });
	}
	const first = out.find((e) => e.t)?.t ?? 0;
	for (const e of out) {
		if (e.t) break;
		e.t = first;
	}
	return out;
}

function firstLine(text: string, max = 80): string {
	const line = text.trim().split("\n")[0];
	return line.length > max ? line.slice(0, max) + "…" : line;
}

/**
 * Merge a session's transcripts into one timeline ordered by time (the main transcript first on
 * ties, as the live reader applies it first), shorten idle gaps to `gapCap`, and mark user prompts,
 * sub-agent spawns, failed tool calls and the start of repeated calls.
 */
export function buildTimeline(src: ReplaySource, gapCap = GAP_CAP_MS): Timeline {
	const streams = [streamEntries(src.main, MAIN_AGENT), ...src.subs.map((s) => streamEntries(s.records, s.agentId))];
	const entries = streams.flat();
	// A loop, not Math.min(...): spreading a long session's entries would overflow the call stack.
	let start = 0;
	for (const e of entries) if (e.t && (!start || e.t < start)) start = e.t;
	for (const e of entries) if (!e.t) e.t = start; // a transcript with no times at all
	entries.sort((a, b) => a.t - b.t); // stable: the main transcript stays first on ties

	const markers: ReplayMarker[] = [];
	const toolNames = new Map<string, string>();
	const seenTools = new Set<string>();
	const failed = new Set<string>();
	const window: (string | undefined)[] = [];
	const counts = new Map<string, number>();
	let repeating = 0; // inputs seen LOOP_REPEATS+ times in the window

	let at = 0;
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (i > 0) at += Math.min(Math.max(0, e.t - entries[i - 1].t), gapCap);
		e.at = at;
		const rec = e.rec;
		const isMain = e.agentId === MAIN_AGENT;
		// Older-style sub-agent records in the main file are skipped by applyRecord too.
		if (isMain && rec.isSidechain) continue;
		const content = rec.message?.content;
		if (rec.type === "user") {
			const prompt = isMain ? userPromptText(rec) : undefined;
			if (prompt) markers.push({ kind: "prompt", at, t: e.t, label: `You: ${firstLine(prompt)}` });
			if (Array.isArray(content)) {
				for (const b of content as Rec[]) {
					if (b?.type !== "tool_result" || !b.is_error || typeof b.tool_use_id !== "string" || failed.has(b.tool_use_id)) continue;
					failed.add(b.tool_use_id);
					markers.push({ kind: "error", at, t: e.t, label: `${toolNames.get(b.tool_use_id) ?? "A tool"} failed` });
				}
			}
		} else if (rec.type === "assistant" && Array.isArray(content)) {
			for (const b of content as Rec[]) {
				if (b?.type !== "tool_use" || typeof b.id !== "string" || seenTools.has(b.id)) continue;
				seenTools.add(b.id);
				const name = String(b.name ?? "tool");
				const input = (b.input ?? {}) as Rec;
				toolNames.set(b.id, name);
				if (isAgentTool(name)) {
					const who = typeof input.description === "string" ? input.description : typeof input.subagent_type === "string" ? input.subagent_type : "a sub-agent";
					markers.push({ kind: "spawn", at, t: e.t, label: `Started ${firstLine(who)}` });
				}
				// Same rule as the board's loop indicator: the same call 3+ times among the last 30.
				const key = LOOP_IGNORED.has(name) ? undefined : name + JSON.stringify(input);
				window.push(key);
				if (key) {
					const n = (counts.get(key) ?? 0) + 1;
					counts.set(key, n);
					if (n === LOOP_REPEATS) {
						if (repeating === 0) markers.push({ kind: "loop", at, t: e.t, label: `Repeating ${name}` });
						repeating++;
					}
				}
				if (window.length > LOOP_WINDOW) {
					const old = window.shift();
					if (old) {
						const n = counts.get(old)! - 1;
						if (n === LOOP_REPEATS - 1) repeating--;
						if (n) counts.set(old, n);
						else counts.delete(old);
					}
				}
			}
		}
	}
	const metas = new Map(src.subs.map((s) => [s.agentId, s.meta] as const));
	return { entries, markers, duration: at, start, end: entries.length ? entries[entries.length - 1].t : start, metas };
}

export interface ReplayInit {
	id: string;
	file: string;
	projectDir: string;
	limits: TextLimits;
	leadName: string;
}

/** Rebuilds a session at any point of its timeline. */
export class ReplayPlayer {
	model: SessionModel;
	/** Entries applied to `model`. */
	applied = 0;
	private snapshots = new Map<number, SessionModel>();

	constructor(readonly timeline: Timeline, private readonly init: ReplayInit) {
		this.model = this.fresh();
		this.snapshots.set(0, structuredClone(this.model));
	}

	private fresh(): SessionModel {
		const m = newSession(this.init.id, this.init.file, this.init.projectDir, this.init.limits);
		m.agents.get(MAIN_AGENT)!.name = this.init.leadName || "Lead";
		return m;
	}

	/** Entries at or before timeline position `pos`. */
	countAt(pos: number): number {
		const es = this.timeline.entries;
		let lo = 0;
		let hi = es.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (es[mid].at <= pos) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	}

	/** The session as it was at timeline position `pos`. */
	seek(pos: number): SessionModel {
		const n = this.countAt(pos);
		if (n < this.applied) {
			let k = Math.floor(n / SNAPSHOT_EVERY) * SNAPSHOT_EVERY;
			while (!this.snapshots.has(k)) k -= SNAPSHOT_EVERY;
			// Snapshots stay untouched: work on a copy.
			this.model = structuredClone(this.snapshots.get(k)!);
			this.applied = k;
		}
		if (this.applied === n) return this.model;
		while (this.applied < n) {
			this.apply(this.timeline.entries[this.applied]);
			this.applied++;
			if (this.applied % SNAPSHOT_EVERY === 0 && !this.snapshots.has(this.applied)) this.snapshots.set(this.applied, structuredClone(this.model));
		}
		for (const a of this.model.agents.values()) linkSubagent(this.model, a);
		return this.model;
	}

	private apply(e: ReplayEntry) {
		if (e.agentId !== MAIN_AGENT && !this.model.agents.has(e.agentId)) {
			// The meta file says how the sub-agent ended up; whether it has finished *yet* comes from its spawn call.
			const meta = this.timeline.metas.get(e.agentId);
			registerSubagent(this.model, e.agentId, meta ? { ...meta, finished: undefined } : undefined);
		}
		applyRecord(this.model, e.rec, e.agentId);
	}

	/** Clock time at timeline position `pos`: the last record's time plus the time since, up to the next record's. */
	clockAt(pos: number): number {
		const es = this.timeline.entries;
		const n = this.countAt(pos);
		if (n === 0) return this.timeline.start;
		const e = es[n - 1];
		const next = es[n];
		const t = e.t + Math.max(0, pos - e.at);
		return next ? Math.min(t, next.t) : t;
	}
}

/** A board-style view of the replayed session at `pos`, judged at that moment's clock time. */
export function replayView(player: ReplayPlayer, pos: number, opts: ClassifyOptions): SessionView {
	const model = player.seek(pos);
	const now = player.clockAt(pos);
	const { state, reason } = classifyWithReason(model, now, undefined, opts);
	return { model, state, reason, indicators: indicators(model, now, opts), currentTool: currentTool(model) };
}
