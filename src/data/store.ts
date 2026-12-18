import { Events } from "obsidian";
import { join } from "path";
import { HEAD_SCAN_BYTES, JsonlTail, applyRecord, linkSubagent, mergeHead, newSession, registerSubagent, scanHead, setTitle, SubagentMeta } from "./transcript";
import { agentIdFromFile, encodeProjectDir, listDirs, listFiles, readJson, resolveClaudeDir, sessionIdFromFile } from "./paths";
import { classifyWithReason, currentTool, indicators, ClassifyOptions } from "./state";
import { LiveStatus, SessionModel, SessionView, STATE_ORDER, TextLimits } from "./types";

export interface StoreOptions {
	claudeDir: string;
	/** Absolute path of the vault, used to pick its project folder. */
	vaultPath: string;
	allProjects: boolean;
	pollMs: number;
	idleMinutes: number;
	/** Only load sessions active within this many hours. */
	lookbackHours: number;
	leadName: string;
	/** Text kept per message / tool result when reading transcripts. */
	limits: TextLimits;
}

interface Tracked {
	model: SessionModel;
	main: JsonlTail;
	subs: Map<string, JsonlTail>;
	subMetaChecked: Map<string, number>;
	/** Whether the skipped head of a large main transcript was scanned for title and first prompt. */
	headScanned: boolean;
}

/**
 * Watches Claude Code transcripts by polling (fs.watch is unreliable on
 * Windows and network drives) and keeps a parsed model per session.
 * Emits "changed" after every successful poll, and "poll-failed" when a poll
 * could not read the transcripts (the previous sessions are kept).
 */
export class SessionStore extends Events {
	private tracked = new Map<string, Tracked>();
	private live: Map<string, LiveStatus> = new Map();
	private timer: number | undefined;
	private polling = false;
	private views: SessionView[] = [];
	lastError: string | undefined;

	constructor(private opts: StoreOptions) {
		super();
	}

	setOptions(opts: StoreOptions) {
		const rescope =
			opts.claudeDir !== this.opts.claudeDir ||
			opts.allProjects !== this.opts.allProjects ||
			opts.vaultPath !== this.opts.vaultPath ||
			opts.limits.messageChars !== this.opts.limits.messageChars ||
			opts.limits.resultChars !== this.opts.limits.resultChars;
		this.opts = opts;
		// Re-read transcripts from scratch so new limits apply to old text too.
		if (rescope) this.tracked.clear();
		this.stop();
		this.start();
	}

	start() {
		void this.poll();
		this.timer = window.setInterval(() => void this.poll(), Math.max(500, this.opts.pollMs));
	}

	stop() {
		if (this.timer !== undefined) window.clearInterval(this.timer);
		this.timer = undefined;
	}

	get claudeDir() {
		return resolveClaudeDir(this.opts.claudeDir);
	}

	get classifyOptions(): ClassifyOptions {
		return { idleMs: this.opts.idleMinutes * 60_000, doneMs: 60 * 60_000 };
	}

	/** Sessions sorted by state then recency. Recomputed on every poll (state depends on the clock). */
	sessions(): SessionView[] {
		return this.views;
	}

	get(sessionId: string): SessionView | undefined {
		return this.views.find((v) => v.model.id === sessionId);
	}

	/** Newest session that is not done (or newest overall). */
	newestActive(): SessionView | undefined {
		const byRecency = [...this.views].sort((a, b) => b.model.lastActivity - a.model.lastActivity);
		return byRecency.find((v) => v.state !== "done" && v.state !== "idle") ?? byRecency[0];
	}

	async poll(): Promise<void> {
		if (this.polling) return;
		this.polling = true;
		try {
			const changed = await this.scan();
			this.lastError = undefined;
			this.recompute();
			this.trigger("changed", changed);
		} catch (e) {
			// Log once per distinct error, not every poll, if a folder stays unreadable.
			if (String(e) !== this.lastError) console.error("[claudian-companion] poll failed", e);
			this.lastError = String(e);
			// Records read before the failure are already applied to the session models (they are
			// real transcript data), so re-derive state, reasons and current tools from them. Otherwise
			// the published views would pair new tool results with the previous poll's state.
			this.recompute();
			// Listeners must still not treat this as a confirmed snapshot; see NeedsYouTracker.pollFailed().
			this.trigger("poll-failed", e);
		} finally {
			this.polling = false;
		}
	}

	private async projectDirs(): Promise<string[]> {
		const projects = join(this.claudeDir, "projects");
		if (this.opts.allProjects) return listDirs(projects);
		return [join(projects, encodeProjectDir(this.opts.vaultPath))];
	}

	private async scan(): Promise<boolean> {
		const cutoff = Date.now() - this.opts.lookbackHours * 3600_000;
		let changed = false;
		const seen = new Set<string>();

		await this.readLive();

		for (const dir of await this.projectDirs()) {
			const files = await listFiles(dir, (n) => n.endsWith(".jsonl"));
			for (const f of files) {
				if (f.mtimeMs < cutoff) continue;
				const id = sessionIdFromFile(f.path);
				seen.add(id);
				let t = this.tracked.get(id);
				if (!t) {
					t = {
						model: newSession(id, f.path, dir, this.opts.limits),
						main: new JsonlTail(f.path),
						subs: new Map(),
						subMetaChecked: new Map(),
						headScanned: false,
					};
					t.model.agents.get("main")!.name = this.opts.leadName || "Lead";
					this.tracked.set(id, t);
				}
				if (await this.readSession(t)) changed = true;
			}
		}
		for (const id of [...this.tracked.keys()]) {
			if (!seen.has(id)) {
				this.tracked.delete(id);
				changed = true;
			}
		}
		return changed;
	}

	private async readSession(t: Tracked): Promise<boolean> {
		let changed = false;
		const recs = await t.main.read();
		for (const r of recs) applyRecord(t.model, r as Record<string, unknown>);
		if (recs.length) changed = true;
		// Large transcripts are read from the tail only: scan the head once for the title and first prompt (#3).
		if (t.main.startOffset > 0 && !t.headScanned) {
			mergeHead(t.model, await scanHead(t.model.file, Math.min(HEAD_SCAN_BYTES, t.main.startOffset)));
			t.headScanned = true;
			changed = true;
		}

		const subDir = join(t.model.projectDir, t.model.id, "subagents");
		const subFiles = await listFiles(subDir, (n) => n.startsWith("agent-") && n.endsWith(".jsonl"));
		for (const f of subFiles) {
			const agentId = agentIdFromFile(f.path);
			let tail = t.subs.get(agentId);
			if (!tail) {
				tail = new JsonlTail(f.path);
				t.subs.set(agentId, tail);
				changed = true;
			}
			// Re-read meta when the transcript changes (it flips `finished`).
			if (t.subMetaChecked.get(agentId) !== f.mtimeMs) {
				const meta = await readJson<SubagentMeta>(f.path.replace(/\.jsonl$/, ".meta.json"));
				registerSubagent(t.model, agentId, meta);
				// Cache only after a successful read, so a failed read is retried next poll.
				t.subMetaChecked.set(agentId, f.mtimeMs);
			}
			const subRecs = await tail.read();
			for (const r of subRecs) applyRecord(t.model, r as Record<string, unknown>, agentId);
			if (subRecs.length) changed = true;
		}
		if (changed) for (const a of t.model.agents.values()) linkSubagent(t.model, a);
		return changed;
	}

	private async readLive() {
		// Build a new map and swap it in only on success, so a failed read keeps the last known statuses.
		const live = new Map<string, LiveStatus>();
		const files = await listFiles(join(this.claudeDir, "sessions"), (n) => n.endsWith(".json"));
		for (const f of files) {
			const s = await readJson<LiveStatus>(f.path);
			if (!s?.sessionId) continue;
			if (s.pid && !pidAlive(s.pid)) continue;
			live.set(s.sessionId, s);
		}
		this.live = live;
	}

	private recompute() {
		// Link sub-agents to their spawning calls first: a poll that failed after reading a
		// completed Agent/Task result has already consumed those records and won't relink them.
		for (const t of this.tracked.values()) for (const a of t.model.agents.values()) linkSubagent(t.model, a);
		const now = Date.now();
		const opts = this.classifyOptions;
		this.views = [...this.tracked.values()]
			.filter((t) => t.model.lastActivity > 0)
			.map((t) => {
				const live = this.live.get(t.model.id);
				if (live?.name && !t.model.title) setTitle(t.model, live.name, "live");
				const { state, reason } = classifyWithReason(t.model, now, live, opts);
				return {
					model: t.model,
					live,
					state,
					reason,
					indicators: indicators(t.model, now, opts),
					currentTool: currentTool(t.model),
				};
			})
			.sort(
				(a, b) =>
					STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.model.lastActivity - a.model.lastActivity,
			);
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}
