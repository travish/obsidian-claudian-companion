import { ItemView, WorkspaceLeaf, setIcon } from "obsidian";
import type ClaudianCompanionPlugin from "../main";
import { STATE_LABEL, STATE_ORDER, SessionState, SessionView } from "../data/types";
import { relTime, sessionTitle, sumTokens, tokens, toolSummary } from "../ui/format";
import { BOARD_VIEW, CLAUDIAN_VIEW, providerBadge, renderIndicators, sourceBadge, stateBadge } from "./shared";
import { sessionSource } from "../data/source";
import { boardTitle } from "../ui/StatusBar";
import { appInternals } from "../ui/internals";

export class BoardView extends ItemView {
	private collapsed = new Set<SessionState>(["done"]);
	/** Sessions of more than one agent (Claude and Codex) are on the board. */
	private mixed = false;
	/** Sessions on the board run in more than one place (Claudian and a terminal). */
	private mixedSources = false;
	/** The title last shown, to refresh the tab when it changes. */
	private shownTitle: string | undefined;

	constructor(leaf: WorkspaceLeaf, private plugin: ClaudianCompanionPlugin) {
		super(leaf);
	}

	getViewType() {
		return BOARD_VIEW;
	}
	getDisplayText() {
		return boardTitle(this.plugin.store);
	}
	getIcon() {
		return "layout-list";
	}

	async onOpen() {
		this.registerEvent(this.plugin.store.on("changed", () => this.render()));
		// Re-render on failures too, so the error banner shows (sessions keep their last known state).
		this.registerEvent(this.plugin.store.on("poll-failed", () => this.render()));
		this.render();
	}

	render() {
		const root = this.contentEl;
		root.empty();
		root.addClass("cc-board");
		const now = Date.now();
		const store = this.plugin.store;
		const views = store.sessions();

		const header = root.createDiv({ cls: "cc-board-header" });
		const title = boardTitle(this.plugin.store);
		header.createEl("h4", { text: title });
		// The tab's title follows when Codex sessions are turned on or off.
		if (this.shownTitle !== undefined && this.shownTitle !== title) (this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
		this.shownTitle = title;
		const actions = header.createDiv({ cls: "cc-actions" });
		const callBtn = actions.createEl("button", { text: "Live call" });
		callBtn.onclick = () => void this.plugin.openCall();
		if (this.app.workspace.getLeavesOfType(CLAUDIAN_VIEW).length > 0 || this.claudianInstalled()) {
			const b = actions.createEl("button", { text: "Open Claudian" });
			b.onclick = () => void this.revealClaudian();
		}

		if (store.demoMode) {
			const demo = root.createDiv({ cls: "cc-demo-banner" });
			demo.createSpan({ text: "Demo mode: a made-up session, played in a loop." });
			const stop = demo.createEl("button", { text: "Stop the demo" });
			stop.onclick = () => void this.plugin.setDemo(false);
		}
		if (store.lastError) root.createDiv({ cls: "cc-error", text: `Could not read sessions; showing the last successful read. ${store.lastError}` });
		if (views.length === 0) {
			// Demo mode was just turned on or off: the sessions to show aren't read yet.
			if (store.loading) {
				root.createDiv({ cls: "cc-empty", text: "Reading sessions…" });
				return;
			}
			const empty = root.createDiv({
				cls: "cc-empty",
				text: `No ${this.plugin.store.codexEnabled ? "agent" : "Claude"} sessions in the last ${this.plugin.settings.lookbackHours}h for ${
					this.plugin.settings.allProjects ? "any project" : "this vault"
				}. Start a chat in Claudian or run claude in the vault folder.`,
			});
			const tryDemo = empty.createDiv({ cls: "cc-empty-actions" }).createEl("button", { text: "Try the demo" });
			tryDemo.onclick = () => void this.plugin.setDemo(true);
			return;
		}

		// Name the agent on each card only once there's more than one kind on the board.
		this.mixed = views.some((v) => v.model.provider === "codex") && views.some((v) => v.model.provider !== "codex");
		// Likewise where they run, among sessions where that is known.
		this.mixedSources = new Set(views.map((v) => sessionSource(v.model.provider, v.model.entrypoint)).filter(Boolean)).size > 1;
		for (const state of STATE_ORDER) {
			const group = views.filter((v) => v.state === state);
			if (!group.length) continue;
			const sec = root.createDiv({ cls: `cc-group cc-group-${state}` });
			const head = sec.createDiv({ cls: "cc-group-head" });
			const isCollapsed = this.collapsed.has(state);
			head.createSpan({ cls: "cc-caret", text: isCollapsed ? "▸" : "▾" });
			stateBadge(head, state, STATE_LABEL[state]);
			head.createSpan({ cls: "cc-count", text: String(group.length) });
			head.onclick = () => {
				if (isCollapsed) this.collapsed.delete(state);
				else this.collapsed.add(state);
				this.render();
			};
			if (isCollapsed) continue;
			for (const v of group) this.card(sec, v, now);
		}
	}

	private card(parent: HTMLElement, v: SessionView, now: number) {
		const card = parent.createDiv({ cls: `cc-card cc-state-border-${v.state}` });
		card.onclick = () => void this.plugin.openCall(v.model.id);
		const top = card.createDiv({ cls: "cc-card-top" });
		if (this.mixed || v.model.provider === "codex") providerBadge(top, v.model.provider);
		const source = sessionSource(v.model.provider, v.model.entrypoint);
		if (this.mixedSources) sourceBadge(top, source);
		top.createSpan({ cls: "cc-card-title", text: sessionTitle(v) });
		top.createSpan({ cls: "cc-card-time", text: relTime(v.model.lastActivity, now) });
		const replay = top.createEl("button", { cls: "clickable-icon cc-card-replay", attr: { "aria-label": "Replay this session" } });
		setIcon(replay, "history");
		replay.onclick = (ev) => {
			ev.stopPropagation(); // not also the card's "open in the call view"
			void this.plugin.replaySession(v.model.id);
		};
		const recap = top.createEl("button", { cls: "clickable-icon cc-card-recap", attr: { "aria-label": "Save recap as note" } });
		setIcon(recap, "file-text");
		recap.onclick = (ev) => {
			ev.stopPropagation();
			void this.plugin.saveRecap(v.model.id);
		};

		const meta = card.createDiv({ cls: "cc-card-meta" });
		const subs = [...v.model.agents.values()].filter((a) => !a.isMain);
		const activeSubs = subs.filter((a) => !a.finished).length;
		meta.createSpan({ text: `⚡ ${tokens(sumTokens(v))}`, attr: { "aria-label": "Output tokens" } });
		if (subs.length) meta.createSpan({ text: `👥 ${activeSubs}/${subs.length}`, attr: { "aria-label": "Active / total sub-agents" } });
		// What started a session that isn't Claudian or a terminal (an editor extension, an app).
		if (v.model.entrypoint && !source) meta.createSpan({ cls: "cc-muted", text: v.model.entrypoint });
		if (this.plugin.settings.allProjects && v.model.cwd) meta.createSpan({ cls: "cc-muted", text: v.model.cwd });
		renderIndicators(meta, v.indicators, now);

		if (v.state === "needs-you" && v.reason) card.createDiv({ cls: "cc-card-reason", text: v.reason });
		if (v.currentTool && v.state !== "done") {
			const t = v.currentTool;
			card.createDiv({
				cls: "cc-card-tool" + (t.end === undefined ? " is-running" : ""),
				text: toolSummary(t.name, t.input),
			});
		} else if (v.model.lastSay && (v.state === "waiting" || v.state === "needs-you")) {
			card.createDiv({ cls: "cc-card-say", text: v.model.lastSay.split("\n")[0].slice(0, 160) });
		}
	}

	private claudianInstalled(): boolean {
		return !!appInternals(this.app).plugins?.enabledPlugins?.has("realclaudian");
	}

	private async revealClaudian() {
		const leaf = this.app.workspace.getLeavesOfType(CLAUDIAN_VIEW)[0];
		if (leaf) {
			await this.app.workspace.revealLeaf(leaf);
			return;
		}
		// No Claudian leaf yet: run its toggle command, which opens one.
		const cmds = appInternals(this.app).commands;
		const id = "realclaudian:open-view"; // "Toggle chat view": opens it when no leaf exists
		if (cmds?.commands?.[id]) cmds.executeCommandById?.(id);
	}
}
