import { t as translate } from "../i18n";
import { Events } from "obsidian";
import { promises as fsp } from "fs";
import { dirname, join } from "path";
import { HEAD_SCAN_BYTES, JsonlTail, applyRecord, linkSubagent, mergeHead, newSession, registerSubagent, scanHead, setTitle, SubagentMeta } from "./transcript";
import { FileInfo, agentIdFromFile, encodeProjectDir, isMissing, listDirs, listFiles, readJson, claudeDirsFromSetting, findExtraClaudeDirs, sessionIdFromFile, uniqueDirs } from "./paths";
import { DemoSession } from "./demo";
import { classifyWithReason, currentTool, indicators, ClassifyOptions } from "./state";
import { CodexThread, LiveStatus, MAIN_AGENT, SessionModel, SessionView, STATE_ORDER, TextLimits } from "./types";
import {
	CODEX_AGENT_PREFIX,
	CodexDataError,
	CodexHead,
	CodexThreadReader,
	RolloutFile,
	RolloutIndex,
	codexMeta,
	forkStart,
	inVaultFolder,
	parseHead,
	parseThreadNames,
	readFirstLine,
	readZstFirstLine,
	resolveCodexHome,
} from "./codex";

/** How often `~/.claude-*` folders are looked for again. */
const EXTRA_DIRS_MS = 60_000;

export interface StoreOptions {
	/** Claude config folders, one per line (#18); empty: $CLAUDE_CONFIG_DIR or ~/.claude. */
	claudeDir: string;
	/** Also read `~/.claude-*` folders that hold a Claude config. */
	claudeDirsAuto?: boolean;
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
	/** Read Codex sessions too (#10). */
	codex?: boolean;
	/** Codex's folder setting ("" for `$CODEX_HOME` or `~/.codex`). */
	codexHome?: string;
	/** Show the demo session (#14) instead of real ones: no folder is read. */
	demo?: boolean;
}

interface ClaudeReader {
	main: JsonlTail;
	subs: Map<string, JsonlTail>;
	subMetaChecked: Map<string, number>;
}

interface CodexReader {
	main: CodexThreadReader;
	/** Sub-agent threads, by agent id. */
	subs: Map<string, CodexThreadReader>;
	/** Threads left out as unreadable (see `SessionStore.codexBadThreads`), by path. */
	skipped: Set<string>;
}

interface Tracked {
	model: SessionModel;
	/** Whether the skipped head of a large main transcript was scanned for title and first prompt. */
	headScanned: boolean;
	claude?: ClaudeReader;
	codex?: CodexReader;
}

/** A Codex session found in a scan: the thread the person started, and the threads it started. */
interface CodexFamily {
	top: RolloutFile;
	head: CodexHead;
	children: { file: RolloutFile; head: CodexHead }[];
}

/**
 * Watches Claude Code transcripts (and Codex rollouts) by polling (fs.watch is unreliable on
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
	/** First lines of Codex threads, by path: they never change once whole. */
	private codexHeads = new Map<string, CodexHead>();
	private codexNames = { sig: "", names: new Map<string, string>() };
	/** Threads whose archive couldn't be decoded, with the file signature it failed at. */
	private codexBadHeads = new Map<string, string>();
	/**
	 * Archives found unreadable after some of their records were applied, with the file signature then.
	 * Their sessions are rebuilt without them (a question they left open would stay open), until they change.
	 */
	private codexBadThreads = new Map<string, string>();
	private codexIndex = new RolloutIndex();
	private demo?: DemoSession;
	/**
	 * Bumped when a setting change starts the reading over (demo mode included), so a poll begun before
	 * then is dropped: it would publish only the sessions it read after the change, or end `loading`.
	 */
	private generation = 0;
	/** Demo mode was turned on or off, and no poll has finished since: nothing is shown yet. */
	loading = false;
	lastError: string | undefined;

	constructor(private opts: StoreOptions) {
		super();
	}

	setOptions(opts: StoreOptions) {
		const rescope =
			opts.claudeDir !== this.opts.claudeDir ||
			!!opts.claudeDirsAuto !== !!this.opts.claudeDirsAuto ||
			opts.allProjects !== this.opts.allProjects ||
			opts.vaultPath !== this.opts.vaultPath ||
			opts.limits.messageChars !== this.opts.limits.messageChars ||
			opts.limits.resultChars !== this.opts.limits.resultChars ||
			!!opts.codex !== !!this.opts.codex ||
			(opts.codexHome ?? "") !== (this.opts.codexHome ?? "") ||
			!!opts.demo !== !!this.opts.demo;
		const demoChanged = !!opts.demo !== !!this.opts.demo;
		this.opts = opts;
		// Re-read transcripts from scratch so new limits apply to old text too.
		if (rescope) {
			this.generation++;
			this.tracked.clear();
			this.live = new Map();
			this.demo = undefined;
		}
		// Other sessions than those shown: show none until they are read (the first read can take a while).
		if (demoChanged) {
			this.loading = true;
			this.views = [];
			this.trigger("changed", true);
		}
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

	/** Whether the demo session is shown instead of real ones. */
	get demoMode(): boolean {
		return !!this.opts.demo;
	}

	/** Whether Codex sessions are read too. */
	get codexEnabled(): boolean {
		return !!this.opts.codex;
	}

	/** The first Claude config folder, for anything not tied to one session. */
	get claudeDir(): string {
		return claudeDirsFromSetting(this.opts.claudeDir)[0];
	}

	/** The Claude config folder a session was read from (its plans are there too). */
	claudeDirOf(model: SessionModel): string {
		return model.provider === "codex" || !model.projectDir ? this.claudeDir : dirname(dirname(model.projectDir));
	}

	/** `~/.claude-*` folders found, looked for again at most once a minute. */
	private extraDirs = { at: 0, dirs: [] as string[] };

	/** Every Claude config folder to read: the setting's, then any `~/.claude-*` found when that's on. */
	async claudeDirs(now = Date.now()): Promise<string[]> {
		const named = claudeDirsFromSetting(this.opts.claudeDir);
		if (!this.opts.claudeDirsAuto) return named;
		if (now - this.extraDirs.at > EXTRA_DIRS_MS) this.extraDirs = { at: now, dirs: await findExtraClaudeDirs() };
		return uniqueDirs([...named, ...this.extraDirs.dirs]);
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
		const generation = this.generation;
		// Begun before the reading was started over: what it read is for the old settings, or partial.
		let stale = false;
		try {
			const changed = await this.scan();
			stale = generation !== this.generation;
			if (!stale) {
				this.lastError = undefined;
				this.loading = false;
				this.recompute();
				this.trigger("changed", changed);
			}
		} catch (e) {
			stale = generation !== this.generation;
			if (!stale) {
				// Log once per distinct error, not every poll, if a folder stays unreadable.
				if (String(e) !== this.lastError) console.error("[claudian-companion] poll failed", e);
				this.lastError = String(e);
				this.loading = false;
				// Records read before the failure are already applied to the session models (they are
				// real transcript data), so re-derive state, reasons and current tools from them. Otherwise
				// the published views would pair new tool results with the previous poll's state.
				this.recompute();
				// Listeners must still not treat this as a confirmed snapshot; see NeedsYouTracker.pollFailed().
				this.trigger("poll-failed", e);
			}
		} finally {
			this.polling = false;
		}
		// The poll setOptions started was skipped while this one ran: read with the new settings now.
		if (stale) void this.poll();
	}

	private async projectDirs(claudeDirs: string[]): Promise<string[]> {
		const out: string[] = [];
		for (const root of claudeDirs) {
			const projects = join(root, "projects");
			if (this.opts.allProjects) out.push(...(await listDirs(projects)));
			else out.push(join(projects, encodeProjectDir(this.opts.vaultPath)));
		}
		return out;
	}

	private async scan(): Promise<boolean> {
		if (this.opts.demo) return this.scanDemo();
		const cutoff = Date.now() - this.opts.lookbackHours * 3600_000;
		let changed = false;
		const seen = new Set<string>();

		const claudeDirs = await this.claudeDirs();
		await this.readLive(claudeDirs);

		// A session id found in more than one folder (a copied or linked config) is read once: from
		// the copy written to last.
		const found = new Map<string, { f: FileInfo; dir: string }>();
		for (const dir of await this.projectDirs(claudeDirs)) {
			for (const f of await listFiles(dir, (n) => n.endsWith(".jsonl"))) {
				if (f.mtimeMs < cutoff) continue;
				const id = sessionIdFromFile(f.path);
				const had = found.get(id);
				if (!had || f.mtimeMs > had.f.mtimeMs) found.set(id, { f, dir });
			}
		}
		{
			for (const [id, { f, dir }] of found) {
				seen.add(id);
				let t = this.tracked.get(id);
				// The newest copy moved to another folder: read that one from the start.
				if (t?.claude && t.model.file !== f.path) {
					this.tracked.delete(id);
					t = undefined;
					changed = true;
				}
				if (!t?.claude) {
					t = {
						model: newSession(id, f.path, dir, this.opts.limits),
						headScanned: false,
						claude: { main: new JsonlTail(f.path), subs: new Map(), subMetaChecked: new Map() },
					};
					t.model.agents.get(MAIN_AGENT)!.name = this.opts.leadName || translate("call.lead");
					this.tracked.set(id, t);
				}
				if (await this.readSession(t, t.claude!)) changed = true;
			}
		}
		if (this.opts.codex && (await this.scanCodex(cutoff, seen))) changed = true;
		for (const id of [...this.tracked.keys()]) {
			if (!seen.has(id)) {
				this.tracked.delete(id);
				changed = true;
			}
		}
		return changed;
	}

	/** Demo mode: the demo session alone, as far as it has played. */
	private scanDemo(): boolean {
		this.demo ??= new DemoSession(this.opts.limits, this.opts.leadName);
		const changed = this.demo.tick(Date.now());
		const model = this.demo.model;
		const known = this.tracked.size === 1 && this.tracked.get(model.id)?.model === model;
		if (!known) {
			this.tracked.clear();
			this.tracked.set(model.id, { model, headScanned: true });
		}
		return changed || !known;
	}

	private async readSession(t: Tracked, r: ClaudeReader): Promise<boolean> {
		let changed = false;
		const recs = await r.main.read();
		for (const rec of recs) applyRecord(t.model, rec);
		if (recs.length) changed = true;
		// Large transcripts are read from the tail only: scan the head once for the title and first prompt (#3).
		if (r.main.startOffset > 0 && !t.headScanned) {
			mergeHead(t.model, await scanHead(t.model.file, Math.min(HEAD_SCAN_BYTES, r.main.startOffset)));
			t.headScanned = true;
			changed = true;
		}

		const subDir = join(t.model.projectDir, t.model.id, "subagents");
		const subFiles = await listFiles(subDir, (n) => n.startsWith("agent-") && n.endsWith(".jsonl"));
		for (const f of subFiles) {
			const agentId = agentIdFromFile(f.path);
			let tail = r.subs.get(agentId);
			if (!tail) {
				tail = new JsonlTail(f.path);
				r.subs.set(agentId, tail);
				changed = true;
			}
			// Re-read meta when the transcript changes (it flips `finished`).
			if (r.subMetaChecked.get(agentId) !== f.mtimeMs) {
				const meta = await readJson<SubagentMeta>(f.path.replace(/\.jsonl$/, ".meta.json"));
				registerSubagent(t.model, agentId, meta);
				// Cache only after a successful read, so a failed read is retried next poll.
				r.subMetaChecked.set(agentId, f.mtimeMs);
			}
			const subRecs = await tail.read();
			for (const rec of subRecs) applyRecord(t.model, rec, agentId);
			if (subRecs.length) changed = true;
		}
		if (changed) for (const a of t.model.agents.values()) linkSubagent(t.model, a);
		return changed;
	}

	/**
	 * A Codex thread's first line, read once it is whole (a compressed thread is decompressed only that
	 * far). A thread whose archive can't be decoded is skipped until its file changes.
	 */
	private async codexHead(f: RolloutFile): Promise<CodexHead | undefined> {
		const known = this.codexHeads.get(f.path);
		if (known) return known;
		const sig = `${f.mtimeMs}:${f.size}`;
		if (this.codexBadHeads.get(f.path) === sig) return undefined;
		let head: CodexHead | undefined;
		try {
			head = parseHead(f.zst ? await readZstFirstLine(f.path) : await readFirstLine(f.path));
		} catch (e) {
			if (isMissing(e)) return undefined; // compressed or deleted since the listing
			if (!(e instanceof CodexDataError)) throw e;
			this.codexBadHeads.set(f.path, sig);
			return undefined;
		}
		if (head?.ownFromLine !== undefined) {
			// A forked sub-agent: its own part starts after a copy of its parent's history.
			let own: number | undefined;
			try {
				own = await forkStart(f.path, f.zst, head.ownFromLine);
			} catch (e) {
				if (isMissing(e)) return undefined;
				if (!(e instanceof CodexDataError)) throw e;
			}
			// Not written yet: try again on the next poll, rather than show the copy as its own.
			if (own === undefined) return undefined;
			// A line without a time: the thread's start is all there is.
			if (Number.isFinite(own)) head.born = own;
		}
		if (head) this.codexHeads.set(f.path, head);
		return head;
	}

	/** The thread a thread belongs to: itself, or (for a sub-agent) the thread the person started. */
	private async codexTop(f: RolloutFile, head: CodexHead, byId: Map<string, RolloutFile>): Promise<{ file: RolloutFile; head: CodexHead } | undefined> {
		let top = f;
		let topHead = head;
		for (let n = 0; topHead.parentId && n < 32; n++) {
			const parent = byId.get(topHead.parentId);
			const parentHead = parent && (await this.codexHead(parent));
			if (!parent || !parentHead) return undefined; // a sub-agent whose parent is gone
			top = parent;
			topHead = parentHead;
		}
		// A thread Codex started itself (a review) is not a session of its own.
		return topHead.child ? undefined : { file: top, head: topHead };
	}

	/**
	 * Codex sessions active within the look-back window: threads the person started in the vault's
	 * folder (any folder with "show every project"), each with every thread it started, however
	 * long ago those went quiet (replay and recaps read them all).
	 */
	private async scanCodex(cutoff: number, seen: Set<string>): Promise<boolean> {
		const home = resolveCodexHome(this.opts.codexHome ?? "");
		const files = await this.codexIndex.list(home, cutoff);
		const byId = new Map(files.map((f) => [f.id, f]));
		// Heads are kept for the files that exist, and dropped with them.
		const paths = new Set(files.map((f) => f.path));
		for (const cache of [this.codexHeads, this.codexBadHeads, this.codexBadThreads]) for (const path of cache.keys()) if (!paths.has(path)) cache.delete(path);
		const families = new Map<string, CodexFamily>();
		// Sessions with a thread active since the cutoff.
		for (const f of files) {
			if (f.mtimeMs < cutoff) continue;
			const head = await this.codexHead(f);
			const top = head && (await this.codexTop(f, head, byId));
			if (!top || families.has(top.file.id)) continue;
			if (!this.opts.allProjects && !inVaultFolder(top.head.cwd, this.opts.vaultPath)) continue;
			families.set(top.file.id, { top: top.file, head: top.head, children: [] });
		}
		if (families.size) {
			// Their threads: started after the earliest of them, so only those files are looked at.
			let earliest = Infinity;
			for (const fam of families.values()) earliest = Math.min(earliest, fam.head.started ?? Math.min(cutoff, fam.top.mtimeMs));
			for (const f of files) {
				if (f.mtimeMs < earliest || families.has(f.id)) continue;
				const head = await this.codexHead(f);
				if (!head?.parentId) continue;
				const top = await this.codexTop(f, head, byId);
				const fam = top && families.get(top.file.id);
				if (fam) fam.children.push({ file: f, head });
			}
			for (const fam of families.values()) fam.children.sort((a, b) => (a.head.started ?? 0) - (b.head.started ?? 0) || (a.file.id < b.file.id ? -1 : 1));
		}

		const names = await this.codexThreadNames(home);
		let changed = false;
		for (const family of families.values()) {
			const id = family.top.id;
			seen.add(id);
			let t = this.tracked.get(id);
			if (!t?.codex || (await this.codexNeedsRebuild(t.codex, family))) {
				t = this.newCodexSession(family, home);
				this.tracked.set(id, t);
				changed = true;
			}
			if (await this.readCodexSession(t, t.codex!, family)) changed = true;
			if (this.foundBadThreads(t.codex!)) {
				// Records from a thread that turned out unreadable were applied: start over without it.
				t = this.newCodexSession(family, home);
				this.tracked.set(id, t);
				await this.readCodexSession(t, t.codex!, family);
				changed = true;
			}
			const name = names.get(id);
			if (name) setTitle(t.model, name, "ai");
		}
		return changed;
	}

	private newCodexSession(family: CodexFamily, home: string): Tracked {
		const model = newSession(family.top.id, family.top.path, home, this.opts.limits);
		model.provider = "codex";
		model.agents.get(MAIN_AGENT)!.name = this.opts.leadName || translate("call.lead");
		return { model, headScanned: false, codex: { main: new CodexThreadReader(family.top, family.head), subs: new Map(), skipped: new Set() } };
	}

	/**
	 * Whether a session must be read again from scratch: one of its threads moved to another file
	 * (compressed, or opened again), or changed in a way that can't be read on from where it was (a
	 * compressed thread rewritten, a plain one truncated). Reading on would repeat what was applied.
	 */
	private async codexNeedsRebuild(r: CodexReader, family: CodexFamily): Promise<boolean> {
		if (r.main.file.path !== family.top.path) return true;
		const children = new Map(family.children.map((c) => [CODEX_AGENT_PREFIX + c.file.id, c.file]));
		for (const [agentId, reader] of r.subs) {
			const file = children.get(agentId);
			// Gone (deleted), or moved to another file: its calls and agent must go, or be read again.
			if (!file || reader.file.path !== file.path) return true;
		}
		// A thread left out as unreadable that has changed since: read it again.
		for (const path of r.skipped) if (!(await this.isBadThread(path))) return true;
		for (const reader of [r.main, ...r.subs.values()]) if (await reader.stale()) return true;
		return false;
	}

	private async readCodexSession(t: Tracked, r: CodexReader, family: CodexFamily): Promise<boolean> {
		const model = t.model;
		let changed = false;
		// What started the thread, as Claude transcripts' `entrypoint` says it (see data/source.ts).
		if (family.head.originator && model.entrypoint !== family.head.originator) {
			model.entrypoint = family.head.originator;
			changed = true;
		}
		const skipMain = await this.isBadThread(family.top.path);
		if (skipMain) r.skipped.add(family.top.path);
		else if (await r.main.read((rec) => applyRecord(model, rec))) changed = true;
		if (r.main.firstPrompt && !t.headScanned) {
			model.firstPrompt = r.main.firstPrompt.slice(0, 200);
			t.headScanned = true;
			changed = true;
		}
		// Replay and recaps read these: a thread that can't be decoded is left out until its file changes.
		const threads: CodexThread[] = r.main.bad || skipMain ? [] : [{ agentId: MAIN_AGENT, path: family.top.path, zst: family.top.zst, cwd: family.head.cwd }];
		for (const { file, head } of family.children) {
			const agentId = CODEX_AGENT_PREFIX + file.id;
			if (!r.subs.has(agentId) && (await this.isBadThread(file.path))) {
				r.skipped.add(file.path);
				continue;
			}
			const parentId = head.parentId && head.parentId !== family.top.id ? CODEX_AGENT_PREFIX + head.parentId : MAIN_AGENT;
			const thread: CodexThread = { agentId, path: file.path, zst: file.zst, cwd: head.cwd, born: head.born, type: head.role, name: head.task || head.nickname, nickname: head.nickname, parentId };
			let reader = r.subs.get(agentId);
			if (!reader) {
				reader = new CodexThreadReader(file, head, agentId);
				r.subs.set(agentId, reader);
				registerSubagent(model, agentId, codexMeta(thread));
				changed = true;
			}
			if (await reader.read((rec) => applyRecord(model, rec, agentId))) changed = true;
			if (!reader.bad) threads.push(thread);
		}
		model.codexThreads = threads;
		if (changed) for (const a of model.agents.values()) linkSubagent(model, a);
		return changed;
	}

	/** Whether a thread is one left out as unreadable, and unchanged since. */
	private async isBadThread(path: string): Promise<boolean> {
		const bad = this.codexBadThreads.get(path);
		if (!bad) return false;
		try {
			const st = await fsp.stat(path);
			if (`${st.mtimeMs}:${st.size}` === bad) return true;
		} catch (e) {
			if (!isMissing(e)) throw e;
		}
		this.codexBadThreads.delete(path);
		return false;
	}

	/** Note the threads of a session found unreadable after records from them were applied; true if any. */
	private foundBadThreads(r: CodexReader): boolean {
		let found = false;
		for (const reader of [r.main, ...r.subs.values()]) {
			if (reader.badAfterApplying === undefined) continue;
			this.codexBadThreads.set(reader.file.path, reader.badAfterApplying);
			found = true;
		}
		return found;
	}

	/** Thread names from `session_index.jsonl`, re-read when it changes. */
	private async codexThreadNames(home: string): Promise<Map<string, string>> {
		const file = join(home, "session_index.jsonl");
		try {
			const st = await fsp.stat(file);
			const sig = `${file}:${st.mtimeMs}:${st.size}`;
			if (sig !== this.codexNames.sig) this.codexNames = { sig, names: parseThreadNames(await fsp.readFile(file, "utf8")) };
		} catch (e) {
			if (!isMissing(e)) throw e;
			this.codexNames = { sig: "", names: new Map() };
		}
		return this.codexNames.names;
	}

	private async readLive(claudeDirs: string[]) {
		// Build a new map and swap it in only on success, so a failed read keeps the last known statuses.
		const live = new Map<string, LiveStatus>();
		for (const root of claudeDirs) {
			const files = await listFiles(join(root, "sessions"), (n) => n.endsWith(".json"));
			for (const f of files) {
				const s = await readJson<LiveStatus>(f.path);
				if (!s?.sessionId || live.has(s.sessionId)) continue;
				if (s.pid && !pidAlive(s.pid)) continue;
				live.set(s.sessionId, s);
			}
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
