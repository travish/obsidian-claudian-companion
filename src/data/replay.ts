import { promises as fsp } from "fs";
import { join } from "path";
import { agentIdFromFile, isMissing, listFiles, readJson } from "./paths";
import { MAX_EVENTS, applyRecord, isAgentTool, linkSubagent, newSession, registerSubagent, SubagentMeta, userPromptText } from "./transcript";
import { classifyWithReason, ClassifyOptions, currentTool, indicators } from "./state";
import { CodexThread, MAIN_AGENT, Provider, SessionModel, SessionView, TextLimits } from "./types";
import { Rec, rec as asRec, scalar } from "./json";
import { CodexDataError, CodexTooLarge, CodexTranslator, codexMeta, readZstText } from "./codex";
import { t } from "../i18n";

/**
 * Session replay (#8). The whole session (its main transcript and every sub-agent transcript) is
 * read once and merged into one timeline. The session at any point is rebuilt with `applyRecord`,
 * the same code that reads live sessions, starting from the nearest snapshot.
 */

/** Idle gaps longer than this are shortened to it, so playback doesn't sit through pauses. */
export const GAP_CAP_MS = 5_000;
/** A snapshot of the rebuilt session is kept every this many records (or more, see MAX_SNAPSHOTS), to make seeking cheap. */
export const SNAPSHOT_EVERY = 500;
/**
 * At most this many snapshots per session: each is a copy of the session (its message and tool ids
 * are shared, see HistorySet), so on long sessions they are spaced further apart rather than piling up.
 */
export const MAX_SNAPSHOTS = 40;
/** Sessions whose transcripts add up to more than this aren't replayed (they are held in memory). */
export const REPLAY_MAX_BYTES = 256 * 1024 * 1024;
/** Playback speeds offered, as multiples of the (gap-shortened) session time. */
export const REPLAY_SPEEDS = [1, 4, 16] as const;
/** Recent tool calls looked at for repeats, as the board's loop indicator does (see state.ts). */
const LOOP_WINDOW = 30;
const LOOP_REPEATS = 3;
/** Tools that legitimately repeat with the same input, as in the board's loop indicator. */
const LOOP_IGNORED = new Set(["TodoWrite", "TaskUpdate"]);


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
		super(t("replay.tooLarge", { mb: Math.round(bytes / 1024 / 1024) }));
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

/** Every record of a session, Claude Code's or Codex's (translated), for replay and recaps. */
export async function loadSessionSource(m: SessionModel, maxBytes = REPLAY_MAX_BYTES): Promise<ReplaySource> {
	// By provider, even with no threads listed (all unreadable, or not polled yet): a Codex session's
	// files are never Claude transcripts.
	if (m.provider === "codex") return loadCodexSource(m.codexThreads ?? [], maxBytes);
	// The demo session's records are in memory: copies, as the loop goes on adding to them.
	if (m.demo) return { main: [...m.demo.main], subs: m.demo.subs.map((x) => ({ ...x, records: [...x.records] })), bytes: 0 };
	return loadReplaySource(m.file, m.projectDir, m.id, maxBytes);
}

/** A Codex session's threads, read whole and translated into Claude Code records. */
export async function loadCodexSource(threads: CodexThread[], maxBytes = REPLAY_MAX_BYTES): Promise<ReplaySource> {
	let bytes = 0;
	const sizes: number[] = [];
	for (const th of threads) {
		let size = 0;
		try {
			size = (await fsp.stat(th.path)).size;
		} catch (e) {
			if (!isMissing(e)) throw e;
		}
		sizes.push(size);
		bytes += size;
	}
	if (bytes > maxBytes) throw new ReplayTooLarge(bytes);
	const src: ReplaySource = { main: [], subs: [], bytes: 0 };
	for (const [i, th] of threads.entries()) {
		if (!sizes[i]) continue;
		let text: string;
		try {
			text = th.zst ? await readZstText(th.path, maxBytes - src.bytes) : await fsp.readFile(th.path, "utf8");
		} catch (e) {
			if (isMissing(e)) continue; // compressed or deleted since the poll
			// Over what's left of the limit once decompressed: the session is too large, as for any transcript.
			if (e instanceof CodexTooLarge) throw new ReplayTooLarge(maxBytes + 1);
			if (e instanceof CodexDataError) continue; // a thread that can't be decoded is left out
			throw e;
		}
		// Counted by what was read: a compressed thread by what it holds, a plain one as it is now (it
		// may have grown since the size check above).
		src.bytes += Buffer.byteLength(text);
		if (src.bytes > maxBytes) throw new ReplayTooLarge(src.bytes);
		const sub = th.agentId !== MAIN_AGENT;
		const tr = new CodexTranslator(th.cwd, sub ? th.born : undefined, sub ? th.agentId : undefined);
		const records: unknown[] = [];
		for (const r of parseJsonl(text)) records.push(...tr.translate(r));
		if (th.agentId === MAIN_AGENT) src.main = records;
		else src.subs.push({ agentId: th.agentId, meta: codexMeta(th), records });
	}
	return src;
}

function recTime(rec: Rec): number {
	const t = typeof rec?.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
	return Number.isFinite(t) ? t : 0;
}

/** Entries of one transcript, each with a clock time: records without one take the time of the record before (or after, at the start). */
function streamEntries(records: unknown[], agentId: string): ReplayEntry[] {
	const out: ReplayEntry[] = [];
	let last = 0;
	for (const record of records) {
		const r = asRec(record);
		if (!r) continue;
		const own = recTime(r);
		if (own) last = own;
		out.push({ rec: r, agentId, t: own || last, at: 0 });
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

	// applyRecord reads a record's own timestamp: give one without a time the time it has here (on a copy).
	for (const e of entries) if (!recTime(e.rec) && e.t) e.rec = { ...e.rec, timestamp: new Date(e.t).toISOString() };

	const markers: ReplayMarker[] = [];
	const toolNames = new Map<string, string>();
	const seenTools = new Set<string>();
	const failed = new Set<string>();
	// Recent tool calls, as the board's loop indicator sees them: the last LOOP_WINDOW calls whose
	// events are still among the session's last MAX_EVENTS events (older ones are dropped from memory).
	const window: { key?: string; event: number }[] = [];
	const counts = new Map<string, number>();
	let repeating = 0; // inputs seen LOOP_REPEATS+ times in the window
	let events = 0; // events applyRecord would have recorded so far
	let hotName = "";
	const expire = () => {
		while (window.length && (window.length > LOOP_WINDOW || window[0].event <= events - MAX_EVENTS)) {
			const old = window.shift()!.key;
			if (!old) continue;
			const n = counts.get(old)! - 1;
			if (n === LOOP_REPEATS - 1) repeating--;
			if (n) counts.set(old, n);
			else counts.delete(old);
		}
	};

	let at = 0;
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (i > 0) at += Math.min(Math.max(0, e.t - entries[i - 1].t), gapCap);
		e.at = at;
		const rec = e.rec;
		const isMain = e.agentId === MAIN_AGENT;
		// Older-style sub-agent records in the main file are skipped by applyRecord too.
		if (isMain && rec.isSidechain) continue;
		const wasRepeating = repeating > 0;
		const content = asRec(rec.message)?.content;
		if (rec.type === "user" && !rec.isMeta) {
			const prompt = userPromptText(rec);
			if (prompt) {
				events++;
				if (isMain) markers.push({ kind: "prompt", at, t: e.t, label: t("marker.prompt", { text: firstLine(prompt) }) });
			}
			if (Array.isArray(content)) {
				for (const b of content as Rec[]) {
					if (b?.type !== "tool_result" || !b.is_error || typeof b.tool_use_id !== "string" || failed.has(b.tool_use_id)) continue;
					failed.add(b.tool_use_id);
					markers.push({ kind: "error", at, t: e.t, label: t("marker.failed", { tool: toolNames.get(b.tool_use_id) ?? t("marker.aTool") }) });
				}
			}
		} else if (rec.type === "assistant" && Array.isArray(content)) {
			for (const b of content as Rec[]) {
				if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
					events++;
					continue;
				}
				if (b?.type !== "tool_use" || typeof b.id !== "string" || seenTools.has(b.id)) continue;
				seenTools.add(b.id);
				events++;
				const name = scalar(b.name) || "tool";
				const input = (b.input ?? {}) as Rec;
				toolNames.set(b.id, name);
				if (isAgentTool(name)) {
					const who = typeof input.description === "string" ? input.description : typeof input.subagent_type === "string" ? input.subagent_type : "a sub-agent";
					markers.push({ kind: "spawn", at, t: e.t, label: t("marker.started", { name: firstLine(who) }) });
				}
				// Same rule as the board's loop indicator: the same call 3+ times among the last 30.
				const key = LOOP_IGNORED.has(name) ? undefined : name + JSON.stringify(input);
				window.push({ key, event: events });
				if (key) {
					const n = (counts.get(key) ?? 0) + 1;
					counts.set(key, n);
					if (n === LOOP_REPEATS) {
						repeating++;
						hotName = name;
					}
				}
			}
		}
		expire();
		// Judged once the record is fully counted, so a call that leaves the window in the same step is gone.
		if (!wasRepeating && repeating > 0) markers.push({ kind: "loop", at, t: e.t, label: t("marker.repeating", { tool: hotName }) });
	}
	const metas = new Map(src.subs.map((s) => [s.agentId, s.meta] as const));
	return { entries, markers, duration: at, start, end: entries.length ? entries[entries.length - 1].t : start, metas };
}

export interface ReplayInit {
	id: string;
	provider?: Provider;
	/** What started the session, when its records don't say (Codex: the thread's originator). */
	entrypoint?: string;
	file: string;
	projectDir: string;
	limits: TextLimits;
	leadName: string;
}

/** Ids in the order a replay first added them, shared by its snapshots. */
interface IdHistory {
	ids: string[];
	at: Map<string, number>;
}

/**
 * A set of ids that only grows, as a session's `countedMessages` and `seenToolIds` do. Its ids are kept
 * once, in a history shared by every snapshot of a replay: each copy holds only how many of them it
 * has, so 40 snapshots of a long session don't each copy every id seen so far. Replaying from a
 * snapshot adds the same ids in the same order, so copies stay prefixes of the history; one that adds
 * a different id falls back to a set of its own, and stays correct.
 */
export class HistorySet {
	private own?: Set<string>;

	constructor(
		private readonly history: IdHistory = { ids: [], at: new Map() },
		private n = 0,
	) {}

	has(id: string): boolean {
		if (this.own) return this.own.has(id);
		const i = this.history.at.get(id);
		return i !== undefined && i < this.n;
	}

	add(id: string): this {
		if (this.own) {
			this.own.add(id);
			return this;
		}
		const { ids, at } = this.history;
		const i = at.get(id);
		if (i !== undefined && i < this.n) return this;
		if (i === this.n) this.n++; // the next id of the history: replaying steps taken before
		else if (i === undefined && this.n === ids.length) {
			at.set(id, ids.length);
			ids.push(id);
			this.n++;
		} else {
			// Not the history's next id: keep a set of its own from here on.
			this.own = new Set(ids.slice(0, this.n));
			this.own.add(id);
		}
		return this;
	}

	get size(): number {
		return this.own ? this.own.size : this.n;
	}

	[Symbol.iterator](): IterableIterator<string> {
		return this.own ? this.own.values() : this.history.ids.slice(0, this.n).values();
	}

	/** A copy that shares the history. */
	fork(): HistorySet {
		const c = new HistorySet(this.history, this.n);
		if (this.own) c.own = new Set(this.own);
		return c;
	}
}

/** A grow-only id set of a replayed session, as a copy (see HistorySet). */
function forkIds(s: Set<string>): Set<string> {
	return (s instanceof HistorySet ? s.fork() : new Set(s)) as unknown as Set<string>;
}

/** A copy of a replayed session; its id sets share their history with the original's. */
function cloneSession(m: SessionModel): SessionModel {
	const { countedMessages, seenToolIds } = m;
	const bare = m as unknown as Record<string, unknown>;
	bare.countedMessages = bare.seenToolIds = undefined;
	let c: SessionModel;
	try {
		c = structuredClone(m);
	} finally {
		m.countedMessages = countedMessages;
		m.seenToolIds = seenToolIds;
	}
	c.countedMessages = forkIds(countedMessages);
	c.seenToolIds = forkIds(seenToolIds);
	return c;
}

/** Rebuilds a session at any point of its timeline. */
export class ReplayPlayer {
	model: SessionModel;
	/** Entries applied to `model`. */
	applied = 0;
	private snapshots = new Map<number, SessionModel>();

	/** Records between snapshots. */
	readonly snapshotEvery: number;

	constructor(readonly timeline: Timeline, private readonly init: ReplayInit) {
		this.model = this.fresh();
		this.snapshots.set(0, cloneSession(this.model));
		this.snapshotEvery = Math.max(SNAPSHOT_EVERY, Math.ceil(timeline.entries.length / MAX_SNAPSHOTS));
	}

	private fresh(): SessionModel {
		const m = newSession(this.init.id, this.init.file, this.init.projectDir, this.init.limits);
		if (this.init.provider) m.provider = this.init.provider;
		if (this.init.entrypoint) m.entrypoint = this.init.entrypoint;
		m.agents.get(MAIN_AGENT)!.name = this.init.leadName || "Lead";
		// Grow-only sets that snapshots share rather than copy (see HistorySet).
		m.countedMessages = new HistorySet() as unknown as Set<string>;
		m.seenToolIds = new HistorySet() as unknown as Set<string>;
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
		const every = this.snapshotEvery;
		let k = Math.floor(n / every) * every;
		while (!this.snapshots.has(k)) k -= every;
		let changed = false;
		// Start from a snapshot going back, or going forward when one is nearer than the current model.
		if (n < this.applied || k > this.applied) {
			// Snapshots stay untouched: work on a copy.
			this.model = cloneSession(this.snapshots.get(k)!);
			this.applied = k;
			changed = true;
		}
		while (this.applied < n) {
			this.apply(this.timeline.entries[this.applied]);
			this.applied++;
			changed = true;
			if (this.applied % every === 0 && !this.snapshots.has(this.applied)) this.snapshots.set(this.applied, cloneSession(this.model));
		}
		if (changed) {
			// Snapshots are taken before linking, so link after restoring one too.
			for (const a of this.model.agents.values()) linkSubagent(this.model, a);
			if (n === this.timeline.entries.length) this.finishUnlinked();
		}
		return this.model;
	}

	/**
	 * At the end of the timeline, a sub-agent whose spawn call isn't known can't be finished by it:
	 * use what its meta file says.
	 */
	private finishUnlinked() {
		for (const a of this.model.agents.values()) {
			if (a.isMain || a.finished || (a.spawnToolUseId && this.model.tools.has(a.spawnToolUseId))) continue;
			if (this.timeline.metas.get(a.id)?.finished) a.finished = true;
		}
	}

	private apply(e: ReplayEntry) {
		if (e.agentId !== MAIN_AGENT && !this.model.agents.has(e.agentId)) {
			// The meta file says how the sub-agent ended up; whether it has finished *yet* comes from its spawn call.
			const meta = this.timeline.metas.get(e.agentId);
			registerSubagent(this.model, e.agentId, meta ? { ...meta, finished: undefined } : undefined);
		}
		applyRecord(this.model, e.rec, e.agentId);
	}

	/**
	 * Clock time at timeline position `pos`. Between two records the clock runs evenly from one's
	 * time to the next's, so a shortened pause still passes in full (and a call waiting through it
	 * reaches the time at which it counts as waiting); after the last record it runs at normal speed.
	 */
	clockAt(pos: number): number {
		const es = this.timeline.entries;
		const n = this.countAt(pos);
		if (n === 0) return this.timeline.start;
		const e = es[n - 1];
		const next = es[n];
		const since = Math.max(0, pos - e.at);
		if (!next) return e.t + since;
		const span = next.at - e.at;
		return span > 0 ? e.t + (since / span) * Math.max(0, next.t - e.t) : e.t;
	}
}

/**
 * The marker Previous (`-1`) or Next (`1`) goes to: an index into `markers` (in timeline order), or
 * -1 if there is none. `index` is the marker last stepped to; while the position is still at it,
 * stepping moves one marker on, so markers at the same position (three sub-agents started by one
 * message) are each visited. Otherwise it is the nearest marker strictly before or after `pos`;
 * Next from the very start also takes markers at position 0 (the first prompt is usually there).
 */
export function stepMarker(markers: readonly { at: number }[], pos: number, index: number | undefined, dir: -1 | 1): number {
	if (index !== undefined && markers[index]?.at === pos) {
		const j = index + dir;
		return j >= 0 && j < markers.length ? j : -1;
	}
	if (dir > 0) return markers.findIndex((m) => m.at > pos || (pos <= 0 && m.at === 0));
	for (let i = markers.length - 1; i >= 0; i--) if (markers[i].at < pos) return i;
	return -1;
}

/** A board-style view of the replayed session at `pos`, judged at that moment's clock time. */
export function replayView(player: ReplayPlayer, pos: number, opts: ClassifyOptions): SessionView {
	const model = player.seek(pos);
	const now = player.clockAt(pos);
	const { state, reason } = classifyWithReason(model, now, undefined, opts);
	return { model, state, reason, indicators: indicators(model, now, opts), currentTool: currentTool(model) };
}
