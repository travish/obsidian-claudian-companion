import { Component, ItemView, MarkdownRenderer, Notice, TAbstractFile, TFile, TFolder, Vault, WorkspaceLeaf, normalizePath, setIcon } from "obsidian";
import { join } from "path";
import { PlanLookup, newPlanLookup, occupiedPaths, planNote, planTitle, planViewKey, refreshPlanFile, safeFileName, uniqueNotePath, vaultFolder } from "../data/plan";
import type { SessionModel } from "../data/types";
import type ClaudianCompanionPlugin from "../main";
import { Agent, BackgroundTask, MAIN_AGENT, stateLabel, SessionEvent, SessionView, ToolCall } from "../data/types";
import { OutputTail, taskOutputTail } from "../data/taskOutput";
import { pendingTools } from "../data/state";
import { isAgentTool, justEndedTaskCall } from "../data/transcript";
import { duration, hue, relTime, sessionTitle, sumTokens, tokens, toolSummary } from "../ui/format";
import { CALL_VIEW, providerBadge, renderContextGauge, renderIndicators, sourceBadge, stateBadge } from "./shared";
import { SessionSource, sessionSource } from "../data/source";
import { contextUsage, overridesFrom } from "../data/models";
import { AgentInspector } from "./AgentInspector";
import { ScreenContext, callKey, renderTestSummary, renderToolBody } from "./screen";
import { testSummary } from "../data/testSummary";
import { GAP_CAP_MS, REPLAY_SPEEDS, ReplayMarker, ReplayPlayer, ReplayTooLarge, buildTimeline, loadSessionSource, replayView, stepMarker } from "../data/replay";
import { morphChildren } from "./morph";
import { vaultRelative } from "../data/paths";
import { t, tn } from "../i18n";
import { leadName } from "../settingsDefs";
import { AVATAR_EXTENSIONS, AvatarImage, AvatarSet } from "../ui/avatars";
import { parseNicknames, subagentNames } from "../data/nicknames";
import { subagentNaming } from "../settingsDefs";

const SPEAKING_MS = 8_000;
const HIDE_FINISHED_MS = 2 * 60_000;
const TICKER_LINES = 14;
/** How often to look for a plan file named after the shown session, when the transcript names none. */
const PLAN_SEARCH_MS = 10_000;

interface CallState {
	sessionId?: string;
}

const GAP_SECONDS = GAP_CAP_MS / 1000;

/** How often playback moves the replay on, in milliseconds. */
const REPLAY_TICK_MS = 100;

/** The replay legend's marker kinds, in order. */
const MARKER_KINDS: ReplayMarker["kind"][] = ["prompt", "spawn", "error", "loop"];

/** A session being replayed (#8): the call view shows it as it was at `pos` on its timeline. */
interface ReplayState {
	sessionId: string;
	title: string;
	player: ReplayPlayer;
	pos: number;
	playing: boolean;
	speed: number;
	/** The scrubber is being dragged: playback mustn't move it under the pointer. */
	dragging: boolean;
	timer?: number;
	/** When playback last moved on (performance.now()), so it advances by the time that really passed. */
	lastTick?: number;
	/** The marker Previous/Next last went to (several can share a position). */
	markerIndex?: number;
	/** The replayed session at `viewPos`, so a redraw doesn't rebuild it. */
	view?: SessionView;
	viewPos: number;
	ui?: { play: HTMLElement; time: HTMLElement; range: HTMLInputElement; speeds: HTMLElement[]; caption: HTMLElement };
}

export class CallView extends ItemView {
	/** Pinned session; undefined = follow newest active (if the setting allows). */
	private pinned: string | undefined;
	private focusAgent: string | undefined;
	/** Agent shown in the inspector panel. */
	private inspectAgent: string | undefined;
	/** Tool call picked in the inspector; shown on the shared screen instead of the live one. */
	private screenToolId: string | undefined;
	private inspector!: AgentInspector;
	private showFinished = false;
	/** The avatar folder's images (#16), read again when the folder or a file in it changes. */
	private avatars?: { folder: string; set: AvatarSet };
	/** Sub-agents' names under the naming setting (#17), worked out once per redraw. */
	private names?: { model: SessionModel; sig: string; names: Map<string, string> };
	/** Avatar images that failed to load: drawn as the built-in avatar instead. */
	private brokenAvatars = new Set<string>();
	private screenKey = "";
	private tickerKey = "";
	/** Output readers for background commands, by task id (see #5). */
	private tails = new Map<string, OutputTail>();
	/** Task ids whose output was read once more after they ended. */
	private finalRead = new Set<string>();
	/** The background command currently on the shared screen, if any. */
	private shownTaskId?: string;
	/** Feed lines the user expanded. Events live as long as the parsed session, so identity is stable. */
	private expanded = new WeakSet<SessionEvent>();
	private els!: { header: HTMLElement; replay: HTMLElement; stage: HTMLElement; inspector: HTMLElement; plan: HTMLElement; screen: HTMLElement; ticker: HTMLElement };
	/** Plan files by session id (see #7), and when one was last looked for. */
	private plans = new Map<string, { lookup: PlanLookup; busy?: boolean }>();
	/** A plan is being saved; further clicks wait for it. */
	private savingPlan = false;
	private planOpen = false;
	private planKey = "";
	/** Owns the rendered plan's Markdown children, replaced on each redraw. */
	private planComponent?: Component;
	/** Replay mode; undefined in live mode. */
	private replay?: ReplayState;
	private replayLoading = false;
	/** Bumped when a replay is started or abandoned, so a load that finishes late is dropped. */
	private replayRequest = 0;
	private replayFrame = 0;
	/** The feed's scroll state, kept from scroll events: reading it while redrawing forces an extra layout. */
	private tickerAtBottom = true;
	private tickerScrollTop = 0;

	constructor(leaf: WorkspaceLeaf, private plugin: ClaudianCompanionPlugin) {
		super(leaf);
	}

	getViewType() {
		return CALL_VIEW;
	}
	getDisplayText() {
		return t("call.title");
	}
	getIcon() {
		return "users";
	}

	getState(): Record<string, unknown> {
		return { sessionId: this.pinned };
	}

	async setState(state: CallState, result: Parameters<ItemView["setState"]>[1]) {
		this.cancelReplay();
		this.pinned = state?.sessionId;
		this.resetSelection();
		if (this.els) this.render();
		await super.setState(state, result);
	}

	/** Pin a session (from the board). Leaves replay mode. */
	showSession(sessionId: string | undefined) {
		this.cancelReplay();
		this.pinned = sessionId;
		this.resetSelection();
		this.render();
	}

	/**
	 * Sessions were read: clear a pin to one that has left the board (#146), and redraw. Only a
	 * successful read of real sessions shows that it's gone: not one still under way, one that
	 * failed ("poll-failed"), or demo mode. A replay sets the pin itself when it ends.
	 */
	onSessionsRead() {
		const store = this.plugin.store;
		if (this.pinned && !this.replay && !store.loading && !store.demoMode && !store.get(this.pinned)) {
			this.pinned = undefined;
			this.resetSelection();
		}
		this.render();
	}

	/** Forget per-session selections when the shown session changes. */
	private resetSelection() {
		this.focusAgent = undefined;
		this.inspectAgent = undefined;
		this.screenToolId = undefined;
		this.screenKey = "";
	}

	/** Apply a focus change without rebuilding the stage: tile highlight and the shared screen only. */
	private refreshFocus() {
		for (const el of Array.from(this.els.stage.querySelectorAll<HTMLElement>(".cc-tile"))) {
			el.toggleClass("is-focused", el.dataset.agentId === this.focusAgent);
		}
		const v = this.current();
		if (v) this.renderScreen(v, this.now());
	}

	/**
	 * Open (or, with undefined, close) the inspector. With `moveFocus`, keyboard focus follows:
	 * into the panel when opening, back to the agent's ⓘ button when closing.
	 */
	inspect(agentId: string | undefined, moveFocus = false) {
		const previous = this.inspectAgent;
		this.inspectAgent = agentId;
		this.render();
		if (!moveFocus) return;
		if (agentId) this.inspector.focus();
		else if (previous) this.infoButton(previous)?.focus();
	}

	private infoButton(agentId: string): HTMLElement | undefined {
		const tile = Array.from(this.els.stage.querySelectorAll<HTMLElement>(".cc-tile")).find((t) => t.dataset.agentId === agentId);
		return tile?.querySelector<HTMLElement>(".cc-tile-info") ?? undefined;
	}

	async onOpen() {
		const root = this.contentEl;
		root.empty();
		root.addClass("cc-call");
		this.els = {
			header: root.createDiv({ cls: "cc-call-header" }),
			replay: root.createDiv({ cls: "cc-replay" }),
			stage: root.createDiv({ cls: "cc-stage" }),
			inspector: root.createDiv(),
			plan: root.createDiv({ cls: "cc-plan" }),
			screen: root.createDiv({ cls: "cc-screen" }),
			ticker: root.createDiv({ cls: "cc-ticker" }),
		};
		this.inspector = new AgentInspector(this.els.inspector, {
			app: this.app,
			component: this,
			leadName: () => leadName(this.plugin.settings),
			agentName: (model, agent) => this.agentName(model, agent),
			contextOverrides: () => overridesFrom(this.plugin.settings.contextWindows),
			showTool: (id) => {
				this.screenToolId = id;
				this.screenKey = "";
				this.render();
			},
			close: () => this.inspect(undefined, true),
		});
		this.els.replay.hide();
		this.registerDomEvent(this.els.ticker, "scroll", () => {
			const t = this.els.ticker;
			this.tickerScrollTop = t.scrollTop;
			this.tickerAtBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 40;
		});
		this.registerEvent(this.plugin.store.on("changed", () => this.onSessionsRead()));
		this.registerEvent(this.plugin.store.on("poll-failed", () => this.render()));
		const onVaultChange = (file: TAbstractFile, oldPath?: string) => {
			const folder = this.avatars?.folder;
			if (folder === undefined) return;
			const inside = (path: string) => folder === "" || path === folder || path.startsWith(folder + "/");
			if (!inside(file.path) && !(oldPath && inside(oldPath))) return;
			this.avatars = undefined;
			this.brokenAvatars.clear();
			this.render();
		};
		this.registerEvent(this.app.vault.on("create", (f) => onVaultChange(f)));
		this.registerEvent(this.app.vault.on("delete", (f) => onVaultChange(f)));
		this.registerEvent(this.app.vault.on("modify", (f) => onVaultChange(f)));
		this.registerEvent(this.app.vault.on("rename", (f, old) => onVaultChange(f, old)));
		this.render();
	}

	/** What an agent is called on the call: the lead name, or a sub-agent's description, type or nickname. */
	private agentName(model: SessionModel, a: Agent): string {
		if (a.isMain) return leadName(this.plugin.settings);
		const s = this.plugin.settings;
		let sig = `${subagentNaming(s)}\n${s.nicknames}`;
		for (const x of model.agents.values()) sig += `\n${x.id}:${x.type ?? ""}:${x.nickname ?? ""}:${x.firstActivity}:${x.name}`;
		if (this.names?.model !== model || this.names.sig !== sig) {
			this.names = { model, sig, names: subagentNames([...model.agents.values()], subagentNaming(s), parseNicknames(s.nicknames)) };
		}
		return this.names.names.get(a.id) ?? a.name;
	}

	/** The avatar folder's images, or undefined when the setting is empty or not a vault folder. */
	private avatarSet(): AvatarSet | undefined {
		const raw = this.plugin.settings.avatarFolder.trim();
		const folder = raw ? vaultFolder(raw) : undefined;
		if (folder === undefined) return undefined;
		const path = folder === "" ? "/" : normalizePath(folder);
		if (this.avatars?.folder === folder) return this.avatars.set;
		const root = path === "/" ? this.app.vault.getRoot() : this.app.vault.getFolderByPath(path);
		const images: AvatarImage[] = [];
		if (root instanceof TFolder) {
			Vault.recurseChildren(root, (f) => {
				if (f instanceof TFile && AVATAR_EXTENSIONS.has(f.extension.toLowerCase())) images.push({ basename: f.basename, src: this.app.vault.getResourcePath(f) });
			});
		}
		this.avatars = { folder, set: new AvatarSet(images) };
		return this.avatars.set;
	}

	async onClose() {
		this.cancelReplay();
	}

	/** The id of the session on show, if any. */
	shownSessionId(): string | undefined {
		return this.current()?.model.id;
	}

	/** The time the view is drawn at: now, or the moment being replayed. */
	private now(): number {
		const r = this.replay;
		return r ? r.player.clockAt(r.pos) : Date.now();
	}

	private current(): SessionView | undefined {
		const r = this.replay;
		if (r) {
			if (!r.view || r.viewPos !== r.pos) {
				r.view = replayView(r.player, r.pos, this.plugin.store.classifyOptions);
				r.viewPos = r.pos;
			}
			return r.view;
		}
		const store = this.plugin.store;
		// A pin to a session that isn't there counts as none, also before onSessionsRead() clears it.
		const pinned = this.pinned ? store.get(this.pinned) : undefined;
		if (pinned) return pinned;
		return this.plugin.settings.followNewest ? store.newestActive() : store.sessions()[0];
	}

	render() {
		if (!this.els) return;
		const v = this.current();
		const now = this.now();
		if (this.replay) this.updateReplayBar();
		this.renderHeader(v, now);
		const { stage, screen, ticker } = this.els;
		// The stage is drawn anew on every refresh and morphed into place (see morphChildren), so tiles
		// survive; if a focused ⓘ button's tile was replaced all the same, focus moves to the new one.
		const active = activeDocument.activeElement as HTMLElement | null;
		const focusedInfo = active?.matches(".cc-tile-info") && stage.contains(active) ? active.closest<HTMLElement>(".cc-tile")?.dataset.agentId : undefined;
		const fresh = createDiv();
		if (v) this.renderStage(v, now, fresh);
		else if (this.plugin.store.loading) fresh.createDiv({ cls: "cc-empty", text: t("board.reading") });
		else fresh.createDiv({ cls: "cc-empty", text: t("call.empty") });
		morphChildren(stage, fresh);
		if (!v) {
			screen.empty();
			ticker.empty();
			this.inspector.clear();
			this.clearPlan();
			this.screenKey = "";
			this.tickerKey = "";
			return;
		}
		if (focusedInfo && !stage.contains(activeDocument.activeElement)) this.infoButton(focusedInfo)?.focus();
		if (this.inspectAgent && v.model.agents.has(this.inspectAgent))
			this.inspector.render(v.model, this.inspectAgent, now, v.state === "working" || v.state === "needs-you");
		else this.inspector.clear();
		this.refreshPlan(v);
		this.renderPlan(v);
		this.renderScreen(v, now);
		this.renderTicker(v);
	}

	/** Drawn anew and morphed into place, so the buttons in it keep focus and pending clicks. */
	private renderHeader(v: SessionView | undefined, now: number) {
		const h = createDiv();
		this.buildHeader(h, v, now);
		morphChildren(this.els.header, h);
	}

	private buildHeader(h: HTMLElement, v: SessionView | undefined, now: number) {
		const row = h.createDiv({ cls: "cc-call-row" });
		if (this.replay) {
			row.createSpan({ cls: "cc-replay-badge", text: t("call.replayBadge") });
			row.createSpan({ cls: "cc-muted cc-replay-note", text: t("call.replayNote") });
		} else {
			const select = row.createEl("select", { cls: "dropdown cc-session-select" });
			select.createEl("option", { value: "", text: this.plugin.settings.followNewest ? t("call.followNewest") : t("call.mostUrgent") });
			for (const s of this.plugin.store.sessions()) {
				const opt = select.createEl("option", {
					value: s.model.id,
					text: `${stateLabel(s.state)} · ${sessionTitle(s).slice(0, 60)}`,
				});
				if (s.model.id === this.pinned) opt.selected = true;
			}
			select.onchange = () => this.showSession(select.value || undefined);
		}

		const fin = row.createEl("button", { cls: "clickable-icon", attr: { "aria-label": this.showFinished ? t("call.hideFinished") : t("call.showFinished") } });
		setIcon(fin, this.showFinished ? "eye" : "eye-off");
		fin.onclick = () => {
			this.showFinished = !this.showFinished;
			this.render();
		};
		if (v && !this.replay) {
			const replay = row.createEl("button", { cls: "clickable-icon cc-replay-start", attr: { "aria-label": t("board.replay") } });
			setIcon(replay, "history");
			replay.disabled = this.replayLoading;
			replay.onclick = () => void this.startReplay(v.model.id);
		}
		if (v) {
			const id = this.replay?.sessionId ?? v.model.id;
			const recap = row.createEl("button", { cls: "clickable-icon cc-recap-save", attr: { "aria-label": t("board.saveRecap") } });
			setIcon(recap, "file-text");
			recap.onclick = () => void this.plugin.saveRecap(id);
		}
		if (!v) return;
		const info = h.createDiv({ cls: "cc-call-info" });
		stateBadge(info, v.state, stateLabel(v.state));
		// In replay, the title the session has now: early on, the transcript may not have one yet.
		if (v.model.provider === "codex") providerBadge(info, v.model.provider);
		sourceBadge(info, sessionSource(v.model.provider, v.model.entrypoint));
		info.createSpan({ cls: "cc-call-title", text: this.replay?.title ?? sessionTitle(v) });
		const meta = h.createDiv({ cls: "cc-card-meta" });
		meta.createSpan({ text: `⚡ ${tokens(sumTokens(v))}` });
		if (v.model.costUSD) meta.createSpan({ text: `$${v.model.costUSD.toFixed(2)}` });
		if (v.model.model) meta.createSpan({ cls: "cc-muted", text: v.model.model.replace(/^claude-/, "") });
		meta.createSpan({ cls: "cc-muted", text: relTime(v.model.lastActivity, now) });
		renderIndicators(meta, v.indicators, now);
	}

	private renderStage(v: SessionView, now: number, stage: HTMLElement) {
		const agents = [...v.model.agents.values()];
		const visible = (a: Agent) => a.isMain || this.showFinished || !a.finished || now - a.lastActivity < HIDE_FINISHED_MS;
		const children = new Map<string, Agent[]>();
		for (const a of agents) {
			if (a.isMain || !visible(a)) continue;
			const p = a.parentId && v.model.agents.has(a.parentId) ? a.parentId : MAIN_AGENT;
			if (!children.has(p)) children.set(p, []);
			children.get(p)!.push(a);
		}
		for (const list of children.values()) list.sort((a, b) => a.firstActivity - b.firstActivity);

		const live = v.state !== "done" && v.state !== "idle";
		const speaker = live
			? agents.filter((a) => now - a.lastActivity < SPEAKING_MS).sort((a, b) => b.lastActivity - a.lastActivity)[0]
			: undefined;
		const pending = pendingTools(v.model);

		const avatars = this.avatarSet();
		const walk = (a: Agent, depth: number, parent: HTMLElement) => {
			this.tile(parent, v, a, depth, a === speaker, pending.find((c) => c.agentId === a.id && !isAgentTool(c.name)), now, avatars);
			for (const c of children.get(a.id) ?? []) walk(c, depth + 1, parent);
		};
		walk(v.model.agents.get(MAIN_AGENT)!, 0, stage);
		const hidden = agents.filter((a) => !visible(a)).length;
		if (hidden) stage.createDiv({ cls: "cc-muted cc-hidden-note", text: tn("call.hidden", hidden) });
	}

	private tile(parent: HTMLElement, v: SessionView, a: Agent, depth: number, speaking: boolean, running: ToolCall | undefined, now: number, avatars?: AvatarSet) {
		const idle = a.finished || now - a.lastActivity > SPEAKING_MS * 4 || v.state === "done";
		const tile = parent.createDiv({
			cls: ["cc-tile", speaking ? "is-speaking" : "", idle ? "is-idle" : "", this.focusAgent === a.id ? "is-focused" : ""].filter(Boolean),
		});
		tile.style.setProperty("--cc-depth", String(depth));
		tile.style.setProperty("--cc-hue", String(hue(a.isMain ? v.model.id : a.id)));
		tile.dataset.agentId = a.id;
		tile.onclick = () => {
			this.focusAgent = this.focusAgent === a.id ? undefined : a.id;
			this.screenToolId = undefined;
			this.screenKey = "";
			// Update in place rather than re-rendering the stage: replacing the tile between the two
			// clicks of a double-click would stop the browser from firing dblclick on it.
			this.refreshFocus();
		};
		// Double-click (or the info button) opens the inspector; a single click still focuses the screen.
		tile.ondblclick = (ev) => {
			ev.preventDefault();
			this.inspect(a.id);
		};
		const image = avatars?.pick({
			isMain: a.isMain,
			key: a.isMain ? v.model.id : a.id,
			names: a.isMain ? [leadName(this.plugin.settings)] : [this.agentName(v.model, a), a.name, a.type],
		});
		const avatarEl = tile.createDiv({ cls: a.isMain ? "cc-avatar is-lead" : "cc-avatar" });
		if (image && !this.brokenAvatars.has(image.src)) {
			avatarEl.addClass("has-image");
			const img = avatarEl.createEl("img", { cls: "cc-avatar-img", attr: { src: image.src, alt: "", draggable: "false" } });
			img.onerror = () => {
				// A file that isn't an image after all: the built-in avatar from now on.
				this.brokenAvatars.add(image.src);
				avatarEl.empty();
				avatarEl.removeClass("has-image");
				avatar(avatarEl, a.isMain);
			};
		} else avatar(avatarEl, a.isMain);
		const body = tile.createDiv({ cls: "cc-tile-body" });
		const name = body.createDiv({ cls: "cc-tile-name" });
		const shown = this.agentName(v.model, a);
		// A nickname or type hides the task description: it stays in the tooltip.
		name.createSpan({ text: shown, attr: shown !== a.name ? { title: a.name } : {} });
		if (a.type && a.type !== shown) name.createSpan({ cls: "cc-muted cc-tile-type", text: a.type });
		const status = body.createDiv({ cls: "cc-tile-status" });
		if (running) {
			status.setText(`${toolSummary(running.name, running.input)} · ${duration(now - running.start)}`);
			status.addClass("is-running");
		} else if (a.finished) status.setText(t("call.done"));
		else if (speaking) status.setText(t("call.talking"));
		else status.setText(relTime(a.lastActivity, now));
		const stats = body.createDiv({ cls: "cc-tile-stats cc-muted" });
		stats.createSpan({ text: `⚡ ${tokens(a.outputTokens)}` });
		const ctx = contextUsage(a.contextTokens, a.model, overridesFrom(this.plugin.settings.contextWindows), a.contextWindow);
		if (ctx) renderContextGauge(stats, ctx);
		if (a.model && !a.isMain) stats.createSpan({ text: a.model.replace(/^claude-/, "") });

		const info = tile.createEl("button", {
			cls: "clickable-icon cc-tile-info" + (this.inspectAgent === a.id ? " is-active" : ""),
			attr: { "aria-label": this.inspectAgent === a.id ? t("call.closeInspector") : a.isMain ? t("call.inspectLead") : t("call.inspect", { name: shown }) },
		});
		setIcon(info, "info");
		info.onclick = (ev) => {
			ev.stopPropagation(); // don't also toggle screen focus
			this.inspect(this.inspectAgent === a.id ? undefined : a.id, true);
		};
		info.ondblclick = (ev) => ev.stopPropagation();
	}

	/** The newest background command still running (for the focused agent, if any). */
	private runningTaskCall(v: SessionView, forAgent: string | undefined, now: number): ToolCall | undefined {
		let best: BackgroundTask | undefined;
		for (const t of v.model.tasks.values()) {
			if (forAgent && t.agentId !== forAgent) continue;
			if (!this.taskLive(v, t, now) || !v.model.tools.has(t.toolId)) continue;
			if (!best || t.start > best.start) best = t;
		}
		return best ? v.model.tools.get(best.toolId) : undefined;
	}

	/**
	 * The background command the screen was showing, if it has ended since and no other tool has
	 * started after that: it stays up for its final read and to show how it ended.
	 */
	private justEndedTaskCall(v: SessionView, forAgent: string | undefined): ToolCall | undefined {
		return this.shownTaskId ? justEndedTaskCall(v.model, this.shownTaskId, forAgent) : undefined;
	}

	/**
	 * Whether a background command still counts as running. Without an end record it normally is;
	 * but if Claude Code is gone (no live status, session idle or done) and the output hasn't
	 * changed for 10 minutes, it was most likely ended with the session.
	 */
	private taskLive(v: SessionView, task: BackgroundTask, now: number): boolean {
		if (task.end !== undefined) return false;
		if (v.live || v.state === "working" || v.state === "needs-you" || v.state === "waiting") return true;
		const tail = this.tails.get(task.id);
		if (!tail?.attempted) return true; // not read yet: no evidence either way
		// No file timestamp (e.g. the file is gone): measure from the start instead.
		const last = tail.mtimeMs || task.start;
		return now - last < 10 * 60_000;
	}

	private tailFor(task: BackgroundTask): OutputTail {
		let tail = this.tails.get(task.id);
		if (!tail) this.tails.set(task.id, (tail = taskOutputTail(task)));
		return tail;
	}

	/** Read new output while the command runs, then once more after it ends, then stop. */
	private followTail(v: SessionView, task: BackgroundTask, tail: OutputTail, running: boolean) {
		if (!running) {
			if (this.finalRead.has(task.id)) return;
			this.finalRead.add(task.id);
		}
		// The final read must not reuse a read that started before the last output was written.
		void tail.read(!running).then(() => this.showTail(tail));
	}

	/**
	 * Put the tail's text into the shared screen's output area, keeping it scrolled to the end.
	 * Only applies if the screen still shows this tail's command (a read may finish after a switch).
	 */
	private showTail(tail: OutputTail, force = false) {
		const out = this.els.screen.querySelector<HTMLElement>(".cc-task-output");
		if (!out || out.dataset.path !== tail.path) return;
		const shown = `${tail.version}:${tail.error ?? ""}`;
		if (!force && out.dataset.shown === shown) return;
		const atEnd = out.scrollHeight - out.scrollTop - out.clientHeight < 8;
		out.dataset.shown = shown;
		out.empty();
		if (tail.text) out.appendText(tail.text);
		else out.createSpan({ cls: "cc-muted", text: tail.error ? "" : tail.attempted ? t("call.noOutputYet") : t("call.readingOutput") });
		if (tail.error) out.createDiv({ cls: "cc-task-error", text: t("call.cantReadOutput", { error: tail.error }) });
		if (atEnd || force) out.scrollTop = out.scrollHeight;
		const summary = this.els.screen.querySelector<HTMLElement>(".cc-test-summary");
		if (summary) renderTestSummary(summary, testSummary(tail.text));
	}

	/** Forget readers for tasks the shown session no longer has. */
	private dropTails(v: SessionView) {
		for (const id of this.tails.keys()) {
			if (!v.model.tasks.has(id)) {
				this.tails.delete(id);
				this.finalRead.delete(id);
			}
		}
	}

	private renderScreen(v: SessionView, now: number) {
		const screen = this.els.screen;
		let call: ToolCall | undefined;
		const forAgent = this.focusAgent;
		const picked = this.screenToolId ? v.model.tools.get(this.screenToolId) : undefined;
		if (this.screenToolId && !picked) this.screenToolId = undefined; // dropped from memory
		const pending = pendingTools(v.model).filter((c) => !isAgentTool(c.name) && (!forAgent || c.agentId === forAgent));
		// A command on screen that just ended comes before other running ones: it still needs its
		// final read and to show how it ended.
		call = picked ?? pending[0] ?? this.justEndedTaskCall(v, forAgent) ?? this.runningTaskCall(v, forAgent, now);
		if (!call) {
			for (let i = v.model.events.length - 1; i >= 0; i--) {
				const ev = v.model.events[i];
				if (!ev.toolId || (forAgent && ev.agentId !== forAgent)) continue;
				const c = v.model.tools.get(ev.toolId);
				if (c && !isAgentTool(c.name)) {
					call = c;
					break;
				}
			}
		}
		this.dropTails(v);
		const task = call?.taskId ? v.model.tasks.get(call.taskId) : undefined;
		this.shownTaskId = task?.id;
		const tail = task ? this.tailFor(task) : undefined;
		const taskRunning = !!task && this.taskLive(v, task, now);
		if (task && tail) this.followTail(v, task, tail, taskRunning);
		const key = call
			? `${v.model.id}:${callKey(call)}:${forAgent ?? ""}:${picked ? "picked" : ""}` + (task ? `:task:${taskRunning}:${task.status ?? ""}` : "")
			: `${v.model.id}:none:${forAgent ?? ""}`;
		const runningLabel = screen.querySelector(".cc-screen-elapsed");
		if (key === this.screenKey) {
			if (runningLabel && call) runningLabel.textContent = duration(now - (task?.start ?? call.start));
			if (tail) this.showTail(tail);
			return;
		}
		this.screenKey = key;
		screen.empty();
		if (!call) {
			screen.createDiv({ cls: "cc-muted cc-screen-empty", text: t("call.screenEmpty") });
			return;
		}
		const bar = screen.createDiv({ cls: "cc-screen-bar" });
		const who = v.model.agents.get(call.agentId);
		bar.createSpan({ cls: "cc-screen-tool", text: call.name });
		bar.createSpan({ cls: "cc-muted", text: who ? this.agentName(v.model, who) : "" });
		if (task) {
			bar.createSpan({ cls: "cc-screen-bg", text: t("call.background") });
			// The output file holds what the command printed by now, not by the moment replayed.
			if (this.replay) bar.createSpan({ cls: "cc-muted", text: t("call.outputNow") });
			if (taskRunning) bar.createSpan({ cls: "cc-screen-elapsed is-running", text: duration(now - task.start) });
			else if (task.end !== undefined)
				bar.createSpan({ cls: "cc-muted", text: `${duration(task.end - task.start)} · ${task.status ?? t("call.ended")}` });
			else bar.createSpan({ cls: "cc-muted", text: t("call.noLongerRunning") });
		} else if (call.end === undefined) bar.createSpan({ cls: "cc-screen-elapsed is-running", text: duration(now - call.start) });
		else bar.createSpan({ cls: "cc-muted", text: `${duration(call.end - call.start)}${call.isError ? ` · ${t("call.failed")}` : ""}` });
		if (picked) {
			const back = bar.createEl("button", { cls: "cc-screen-back", text: t("call.backToLive") });
			back.onclick = () => {
				this.screenToolId = undefined;
				this.screenKey = "";
				this.render();
			};
		}
		const ctx: ScreenContext = {
			link: (p) => this.fileLink(p),
			// A replay shows the image as it was read; the vault's copy may have changed since.
			vaultImage: (p) => (this.replay ? undefined : this.vaultImage(p)),
			background: task ? { running: taskRunning } : undefined,
			// Not in a replay: the question was answered long ago.
			answerIn: this.replay ? undefined : answerPlace(sessionSource(v.model.provider, v.model.entrypoint)),
		};
		renderToolBody(screen.createDiv({ cls: "cc-screen-body" + (call.isError ? " is-error" : "") }), call, ctx);
		const outEl = screen.querySelector<HTMLElement>(".cc-task-output");
		if (outEl && task) outEl.dataset.path = task.outputPath;
		if (tail) this.showTail(tail, true);
	}

	private renderTicker(v: SessionView, force = false) {
		const ticker = this.els.ticker;
		const evs = v.model.events.filter((e) => e.kind !== "tool" && e.text).slice(-TICKER_LINES);
		const last = evs[evs.length - 1];
		// Only rebuild when lines change, so expanded text and scroll position survive polling.
		const { feedPreviewChars, feedPreviewLines } = this.plugin.settings;
		const key = `${v.model.id}:${evs.length}:${last?.ts}:${last?.text?.length}:${feedPreviewChars}:${feedPreviewLines}`;
		if (!force && key === this.tickerKey) return;
		this.tickerKey = key;
		const atBottom = this.tickerAtBottom;
		const scrollTop = this.tickerScrollTop;
		ticker.empty();
		const { feedPreviewChars: maxChars, feedPreviewLines: maxLines } = this.plugin.settings;
		for (const e of evs) {
			const text = e.text ?? "";
			const open = this.expanded.has(e);
			const flat = text.replace(/\s+/g, " ").trim();
			const clipped = maxChars > 0 && flat.length > maxChars;
			const row = ticker.createDiv({ cls: `cc-line cc-line-${e.kind}${open ? " is-expanded" : ""}` });
			const a = v.model.agents.get(e.agentId);
			const who = e.kind === "prompt" ? (e.agentId === MAIN_AGENT ? t("call.you") : t("call.brief")) : a ? this.agentName(v.model, a) : t("call.agent");
			row.createSpan({ cls: "cc-line-who", text: who });
			const body = row.createDiv({ cls: "cc-line-text" });
			if (open) {
				void MarkdownRenderer.render(this.app, text, body, "", this);
			} else {
				body.setText(clipped ? flat.slice(0, maxChars) + "…" : flat);
				if (maxLines > 0) {
					body.addClass("is-clamped");
					body.style.setProperty("--cc-clamp", String(maxLines));
				}
			}
			row.setAttr("aria-label", open ? t("call.collapse") : t("call.expand"));
			row.onclick = (ev) => {
				// Let links and selections inside an expanded message work.
				if ((ev.target as HTMLElement).closest("a") || window.getSelection()?.toString()) return;
				if (open) this.expanded.delete(e);
				else this.expanded.add(e);
				this.renderTicker(v, true);
			};
		}
		if (force || !atBottom) ticker.scrollTop = scrollTop;
		else ticker.scrollTop = ticker.scrollHeight;
	}

	/** Load a session's whole history and show it from the start, playing. */
	async startReplay(sessionId: string) {
		const v = this.plugin.store.get(sessionId);
		if (!v) {
			new Notice(t("notice.sessionGone"));
			return;
		}
		// The newest request wins: one still loading is dropped when it finishes.
		const req = ++this.replayRequest;
		this.replayLoading = true;
		this.endReplay();
		// Redraw the header now: its Replay button turns disabled, so clicks can't start another load.
		this.render();
		this.replayMessage(t("replay.loading"));
		try {
			const m = v.model;
			const source = await loadSessionSource(m);
			// Another session was picked, another replay started, or the view closed meanwhile.
			if (req !== this.replayRequest) return;
			const timeline = buildTimeline(source);
			if (!timeline.entries.length) {
				new Notice(t("replay.nothing"));
				this.hideReplayBar();
				return;
			}
			const s = this.plugin.settings;
			const player = new ReplayPlayer(timeline, {
				id: m.id,
				provider: m.provider,
				entrypoint: m.provider === "codex" ? m.entrypoint : undefined,
				file: m.file,
				projectDir: m.projectDir,
				limits: { messageChars: s.storedMessageChars, resultChars: s.storedResultChars },
				leadName: leadName(s),
			});
			this.pinned = sessionId;
			this.resetSelection();
			this.tickerKey = "";
			this.planKey = "";
			this.replay = { sessionId, title: sessionTitle(v), player, pos: 0, playing: false, speed: 1, dragging: false, viewPos: -1 };
			this.buildReplayBar();
			this.play(true);
		} catch (e) {
			if (req !== this.replayRequest) return;
			new Notice(e instanceof ReplayTooLarge ? `${e.message}.` : t("replay.failed", { error: (e as Error).message }));
			this.hideReplayBar();
		} finally {
			if (req === this.replayRequest) {
				this.replayLoading = false;
				if (!this.replay) this.render();
			}
		}
	}

	/** Leave replay mode, and drop a replay still loading. */
	private cancelReplay() {
		this.replayRequest++;
		if (this.replayLoading) {
			this.replayLoading = false;
			this.hideReplayBar();
		}
		this.endReplay();
	}

	/** Leave replay mode, back to the live view of the same session. */
	exitReplay() {
		const id = this.replay?.sessionId;
		this.cancelReplay();
		this.pinned = id && this.plugin.store.get(id) ? id : undefined;
		this.render();
	}

	private endReplay() {
		if (!this.replay) return;
		this.stopReplayTimer();
		if (this.replayFrame) window.cancelAnimationFrame(this.replayFrame);
		this.replayFrame = 0;
		this.replay = undefined;
		this.hideReplayBar();
		this.resetSelection();
		this.tickerKey = "";
		this.planKey = "";
	}

	private stopReplayTimer() {
		const r = this.replay;
		if (r?.timer !== undefined) window.clearInterval(r.timer);
		if (r) r.timer = undefined;
	}

	private play(on: boolean) {
		const r = this.replay;
		if (!r) return;
		// Play again from the start once the end is reached.
		if (on && r.pos >= r.player.timeline.duration) r.pos = 0;
		if (on) r.markerIndex = undefined; // a new run: Previous/Next go from the position again
		r.playing = on;
		r.lastTick = performance.now();
		this.stopReplayTimer();
		if (on) r.timer = window.setInterval(() => this.tick(), REPLAY_TICK_MS);
		this.render();
	}

	private tick() {
		const r = this.replay;
		if (!r?.playing) return;
		// Move by the time that really passed: a slow redraw or a throttled timer mustn't slow playback.
		// (Capped, so coming back to a window that was in the background doesn't leap ahead.)
		const t = performance.now();
		const elapsed = Math.min(1000, t - (r.lastTick ?? t));
		r.lastTick = t;
		if (r.dragging) return;
		const end = r.player.timeline.duration;
		r.pos = Math.min(end, r.pos + elapsed * r.speed);
		if (elapsed > 0) r.markerIndex = undefined;
		if (r.pos >= end) {
			r.playing = false;
			this.stopReplayTimer();
		}
		this.render();
	}

	/** Seek to `pos`. Only a marker jump (`keepMarker`) keeps the marker stepped to; any other move forgets it. */
	private seekTo(pos: number, keepMarker = false) {
		const r = this.replay;
		if (!r) return;
		if (!keepMarker) r.markerIndex = undefined;
		r.pos = Math.max(0, Math.min(r.player.timeline.duration, pos));
		this.render();
	}

	/** Seek to the previous (`-1`) or next (`1`) timeline marker, and say which it is. */
	private jumpMarker(dir: -1 | 1) {
		const r = this.replay;
		if (!r) return;
		const ms = r.player.timeline.markers;
		const i = stepMarker(ms, r.pos, r.markerIndex, dir);
		if (i >= 0) this.goToMarker(i);
		else {
			this.seekTo(dir < 0 ? 0 : r.player.timeline.duration);
			r.ui?.caption.setText(dir < 0 ? t("replay.start") : t("replay.end"));
		}
	}

	private goToMarker(i: number) {
		const r = this.replay;
		const m = r?.player.timeline.markers[i];
		if (!r || !m) return;
		r.markerIndex = i;
		this.seekTo(m.at, true);
		// Shown under the timeline and read out by screen readers (the caption is a live region).
		this.replay?.ui?.caption.setText(`${clockTime(m.t)} · ${m.label}`);
	}

	/** Redraw at most once a frame while the scrubber is dragged. */
	private scheduleReplayRender() {
		if (this.replayFrame) return;
		this.replayFrame = window.requestAnimationFrame(() => {
			this.replayFrame = 0;
			this.render();
		});
	}

	private replayMessage(text: string) {
		if (!this.els) return;
		this.els.replay.empty();
		this.els.replay.show();
		this.els.replay.createDiv({ cls: "cc-muted", text });
	}

	private hideReplayBar() {
		if (!this.els) return;
		this.els.replay.empty();
		this.els.replay.hide();
	}

	/** Build the replay controls once; `updateReplayBar` keeps them current (rebuilding would break a drag). */
	private buildReplayBar() {
		const r = this.replay!;
		const tl = r.player.timeline;
		const el = this.els.replay;
		el.empty();
		el.show();
		const controls = el.createDiv({ cls: "cc-replay-controls" });
		const button = (icon: string, label: string, onclick: () => void) => {
			const b = controls.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
			setIcon(b, icon);
			b.onclick = onclick;
			return b;
		};
		button("skip-back", t("replay.previous"), () => this.jumpMarker(-1));
		const play = button("play", "Play", () => this.play(!r.playing));
		play.addClass("cc-replay-play");
		button("skip-forward", t("replay.next"), () => this.jumpMarker(1));
		const time = controls.createSpan({ cls: "cc-replay-time", attr: { title: t("replay.gaps", { s: GAP_SECONDS }) } });
		const group = controls.createDiv({ cls: "cc-replay-speeds", attr: { role: "group", "aria-label": t("replay.speed") } });
		const speeds = REPLAY_SPEEDS.map((n) => {
			const b = group.createEl("button", { text: `${n}×`, attr: { "aria-label": t("replay.playAt", { n }) } });
			b.onclick = () => {
				r.speed = n;
				r.lastTick = performance.now();
				this.updateReplayBar();
			};
			return b;
		});
		const exit = controls.createEl("button", { cls: "cc-replay-exit", text: t("replay.exit") });
		exit.onclick = () => this.exitReplay();

		const track = el.createDiv({ cls: "cc-replay-track" });
		const marks = track.createDiv({ cls: "cc-replay-markers" });
		// Markers are buttons with their label, kept out of the tab order (a session can have hundreds):
		// from the keyboard, the previous/next buttons step through them and the caption names each.
		tl.markers.forEach((m, i) => {
			const label = `${clockTime(m.t)} · ${m.label}`;
			const dot = marks.createEl("button", { cls: `cc-replay-marker is-${m.kind}`, attr: { title: label, "aria-label": label, tabindex: "-1" } });
			dot.style.left = `${tl.duration ? (m.at / tl.duration) * 100 : 0}%`;
			dot.onclick = () => this.goToMarker(i);
		});
		const range = track.createEl("input", {
			cls: "cc-replay-range",
			// Step 1: the end of the timeline needn't be a round number, and the scrubber must reach it.
			attr: { type: "range", min: "0", max: String(tl.duration), step: "1", "aria-label": t("replay.position") },
		});
		range.oninput = () => {
			r.pos = Number(range.value);
			r.markerIndex = undefined;
			this.scheduleReplayRender();
		};
		// The value is in milliseconds: arrow keys move a second, Page Up/Down ten (Home/End work as they are).
		range.onkeydown = (ev) => {
			const step = { ArrowLeft: -1000, ArrowDown: -1000, ArrowRight: 1000, ArrowUp: 1000, PageDown: -10_000, PageUp: 10_000 }[ev.key];
			if (step === undefined) return;
			ev.preventDefault();
			r.ui?.caption.setText("");
			this.seekTo(r.pos + step);
		};
		range.onpointerdown = () => (r.dragging = true);
		range.onpointerup = range.onpointercancel = () => (r.dragging = false);
		range.onchange = () => {
			r.dragging = false;
			r.ui?.caption.setText("");
			this.seekTo(Number(range.value));
		};

		const legend = el.createDiv({ cls: "cc-replay-legend cc-muted" });
		for (const kind of MARKER_KINDS) {
			const n = tl.markers.filter((m) => m.kind === kind).length;
			if (!n) continue;
			const item = legend.createSpan({ cls: "cc-replay-legend-item" });
			item.createSpan({ cls: `cc-replay-marker is-${kind}` });
			item.appendText(tn(`replay.${kind}`, n));
		}
		const caption = el.createDiv({ cls: "cc-replay-caption", attr: { "aria-live": "polite" } });
		r.ui = { play, time, range, speeds, caption };
		this.updateReplayBar();
	}

	private updateReplayBar() {
		const r = this.replay;
		if (!r?.ui) return;
		const { play, time, range, speeds } = r.ui;
		setIcon(play, r.playing ? "pause" : "play");
		play.setAttr("aria-label", r.playing ? t("replay.pause") : t("replay.play"));
		time.setText(`${clockTime(r.player.clockAt(r.pos))} · ${duration(r.pos)} / ${duration(r.player.timeline.duration)}`);
		if (!r.dragging) range.value = String(r.pos);
		range.setAttr("aria-valuetext", t("replay.positionText", { pos: duration(r.pos), total: duration(r.player.timeline.duration), clock: clockTime(r.player.clockAt(r.pos)) }));
		speeds.forEach((b, i) => {
			const on = REPLAY_SPEEDS[i] === r.speed;
			b.toggleClass("is-active", on);
			b.setAttr("aria-pressed", String(on));
		});
	}

	/** The plans folder of the Claude config folder the session was read from. */
	private plansDir(model: SessionModel): string {
		return join(this.plugin.store.claudeDirOf(model), "plans");
	}

	/**
	 * Read the session's plan file in the background: the file the transcript names (if it is in
	 * the plans folder), else one named after the session. Redraws the plan when it changed.
	 */
	private refreshPlan(v: SessionView) {
		// A replay shows the plan as the transcript had it then; the plan file holds today's.
		if (this.replay) return;
		const id = v.model.id;
		let st = this.plans.get(id);
		if (!st) this.plans.set(id, (st = { lookup: newPlanLookup() }));
		if (st.busy) return;
		const state = st;
		state.busy = true;
		void (async () => {
			let changed = false;
			try {
				changed = await refreshPlanFile(state.lookup, this.plansDir(v.model), id, v.model.plan?.path, Date.now(), PLAN_SEARCH_MS);
			} catch {
				// The plans folder couldn't be listed; the transcript's text is shown meanwhile.
			} finally {
				state.busy = false;
			}
			const cur = this.current();
			if (changed && cur?.model.id === id) this.renderPlan(cur);
		})();
	}

	private clearPlan() {
		this.els.plan.empty();
		this.els.plan.hide();
		this.planKey = "";
		if (this.planComponent) this.removeChild(this.planComponent);
		this.planComponent = undefined;
	}

	/** The plan section: a collapsible header with the plan's title, and the plan as Markdown. */
	private renderPlan(v: SessionView) {
		const file = this.replay ? undefined : this.plans.get(v.model.id)?.lookup.file;
		const fromFile = file?.text !== undefined;
		const text = fromFile ? file.text! : v.model.plan?.text;
		if (!text?.trim()) {
			if (this.planKey !== "none") {
				this.clearPlan();
				this.planKey = "none";
			}
			return;
		}
		const plan = v.model.plan;
		const updated = fromFile ? file.mtimeMs : plan?.t ?? 0;
		const key = planViewKey(v.model.id, this.planOpen, fromFile ? file : undefined, plan, text);
		if (key === this.planKey) return;
		this.planKey = key;
		const el = this.els.plan;
		// Rebuilding replaces the buttons: keep keyboard focus on the one that had it.
		const active = activeDocument.activeElement;
		const refocus = active && el.contains(active) ? (active.matches(".cc-plan-save") ? ".cc-plan-save" : ".cc-plan-toggle") : undefined;
		el.empty();
		el.show();
		if (this.planComponent) this.removeChild(this.planComponent);
		this.planComponent = undefined;
		const title = planTitle(text, sessionTitle(v));
		const head = el.createDiv({ cls: "cc-plan-head" });
		const toggle = head.createEl("button", {
			cls: "cc-plan-toggle",
			attr: { "aria-expanded": String(this.planOpen), "aria-label": this.planOpen ? t("plan.hide") : t("plan.show") },
		});
		setIcon(toggle.createSpan({ cls: "cc-plan-chevron" }), this.planOpen ? "chevron-down" : "chevron-right");
		toggle.createSpan({ cls: "cc-plan-label", text: t("plan.label") });
		toggle.createSpan({ cls: "cc-plan-title", text: title });
		toggle.onclick = () => {
			this.planOpen = !this.planOpen;
			this.planKey = "";
			const cur = this.current();
			if (cur) this.renderPlan(cur);
		};
		if (plan?.approved) head.createSpan({ cls: "cc-plan-approved", text: t("plan.approved") });
		if (updated) {
			const d = new Date(updated);
			const sameDay = d.toDateString() === new Date().toDateString();
			const when = sameDay ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString();
			head.createSpan({ cls: "cc-muted cc-plan-time", text: t("plan.updated", { when }), attr: { title: d.toLocaleString() } });
		}
		const save = head.createEl("button", { cls: "cc-plan-save", text: t("plan.save") });
		save.disabled = this.savingPlan;
		// Everything saved is taken now, with the text: a poll during the save mustn't mix in a newer state.
		const approved = plan?.approved;
		save.onclick = () => void this.savePlan(v.model, text, title, updated, approved, fromFile ? file.path : plan?.path);
		if (refocus) el.querySelector<HTMLElement>(refocus)?.focus();
		if (!this.planOpen) return;
		const body = el.createDiv({ cls: "cc-plan-body markdown-rendered" });
		this.planComponent = this.addChild(new Component());
		void MarkdownRenderer.render(this.app, text, body, "", this.planComponent);
	}

	/** Write the plan to a new note in the plan folder and open it. */
	private async savePlan(model: SessionModel, text: string, title: string, updated: number, approved: boolean | undefined, planFile?: string) {
		// Two saves at once could both pick the same free name.
		if (this.savingPlan) return;
		this.savingPlan = true;
		const sessionId = model.id;
		const project = model.cwd;
		const setDisabled = (on: boolean) => {
			const btn = this.els.plan.querySelector<HTMLButtonElement>(".cc-plan-save");
			if (btn) btn.disabled = on;
		};
		setDisabled(true);
		try {
			const setting = vaultFolder(this.plugin.settings.planFolder);
			if (setting === undefined) {
				new Notice(t("plan.badFolder"));
				return;
			}
			const folder = setting && normalizePath(setting);
			const adapter = this.app.vault.adapter;
			if (folder && !(await adapter.exists(folder))) await this.app.vault.createFolder(folder);
			// Ask the disk, not the vault index: it also sees hidden folders, and names that differ only in case.
			const taken = occupiedPaths(await adapter.list(folder || "/"));
			const path = uniqueNotePath(folder, safeFileName(title), (p) => taken.has(p.toLowerCase()));
			const note = planNote(text, {
				title,
				sessionId,
				updated: updated || Date.now(),
				project,
				approved,
				planFile,
			});
			const file = await this.app.vault.create(path, note);
			new Notice(t("plan.saved", { path }));
			await this.app.workspace.getLeaf("tab").openFile(file);
		} catch (e) {
			new Notice(t("plan.saveFailed", { error: (e as Error).message }));
		} finally {
			this.savingPlan = false;
			setDisabled(false);
		}
	}

	/** The vault-relative path of an absolute path inside the vault, or undefined. */
	private vaultRelative(path: string): string | undefined {
		return vaultRelative(path, this.plugin.vaultPath);
	}

	/** A resource URL for an image file in the vault, so it is shown without keeping a copy. */
	private vaultImage(path: string): string | undefined {
		const rel = this.vaultRelative(path);
		const file = rel ? this.app.vault.getAbstractFileByPath(rel) : null;
		return file instanceof TFile ? this.app.vault.getResourcePath(file) : undefined;
	}

	/** Make an absolute path inside the vault into a clickable link. */
	private fileLink(path: string): HTMLElement {
		const el = createSpan({ cls: "cc-path", text: path });
		const rel = this.vaultRelative(path);
		if (rel) {
			el.addClass("cc-link");
			el.onclick = (ev) => {
				ev.stopPropagation();
				void this.app.workspace.openLinkText(rel, "", ev.ctrlKey || ev.metaKey);
			};
		}
		return el;
	}
}

/** Original avatar: a rounded "screen-face" with eyes and a mouth that moves when the agent talks. */
function avatar(el: HTMLElement, lead: boolean) {
	const svg = el.createSvg("svg", { attr: { viewBox: "0 0 40 40", width: "40", height: "40", "aria-hidden": "true" } });
	svg.createSvg("rect", { cls: "cc-av-head", attr: { x: 4, y: 6, width: 32, height: 28, rx: 9 } });
	if (lead) svg.createSvg("path", { cls: "cc-av-crown", attr: { d: "M13 6 L16 1 L20 5 L24 1 L27 6 Z" } });
	else svg.createSvg("line", { cls: "cc-av-antenna", attr: { x1: 20, y1: 6, x2: 20, y2: 1 } });
	svg.createSvg("circle", { cls: "cc-av-eye", attr: { cx: 14, cy: 18, r: 2.6 } });
	svg.createSvg("circle", { cls: "cc-av-eye", attr: { cx: 26, cy: 18, r: 2.6 } });
	svg.createSvg("rect", { cls: "cc-av-mouth", attr: { x: 14, y: 25, width: 12, height: 3, rx: 1.5 } });
}

/** A clock time with seconds, e.g. "10:42:13", with the date in front when it isn't today. */
function clockTime(t: number): string {
	const d = new Date(t);
	const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
	return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/** Where you answer a session's question, for the shared screen. */
function answerPlace(source: SessionSource | undefined): string | undefined {
	return source === "claudian" ? t("call.answerInClaudian") : source === "terminal" ? t("call.answerInTerminal") : undefined;
}
