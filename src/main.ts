import { FileSystemAdapter, Notice, Plugin, WorkspaceLeaf, getLanguage } from "obsidian";
import { setLanguage, t } from "./i18n";
import { leadName } from "./settingsDefs";
import { SessionStore, StoreOptions } from "./data/store";
import { CompanionSettingTab, CompanionSettings, DEFAULT_SETTINGS, codexEnabled } from "./settings";
import { StatusBar } from "./ui/StatusBar";
import { Notifier } from "./ui/Notifier";
import { DEFAULT_TEXT_LIMITS, SessionView } from "./data/types";
import { newSession } from "./data/transcript";
import { BoardView } from "./views/BoardView";
import { CallView } from "./views/CallView";
import { BOARD_VIEW, CALL_VIEW } from "./views/shared";
import { RecapPaths } from "./recap/recapPaths";
import { RecapSessionModal, saveRecap } from "./recap/saveRecap";

export default class ClaudianCompanionPlugin extends Plugin {
	settings!: CompanionSettings;
	store!: SessionStore;
	vaultPath = "";
	/** Where each session's recap note is; saved in the same file as the settings. */
	recapPaths = new RecapPaths();
	private statusBar?: StatusBar;
	private notifier?: Notifier;

	async onload() {
		// Obsidian's language, read once: Obsidian restarts when it changes.
		setLanguage(getLanguage());
		await this.loadSettings();
		const adapter = this.app.vault.adapter;
		this.vaultPath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";

		this.store = new SessionStore(this.storeOptions());
		this.registerView(BOARD_VIEW, (leaf) => new BoardView(leaf, this));
		this.registerView(CALL_VIEW, (leaf) => new CallView(leaf, this));

		this.addRibbonIcon("users", t("ribbon.liveCall"), () => void this.openCall());
		this.addCommand({ id: "open-board", name: t("command.openBoard"), callback: () => void this.openBoard() });
		this.addCommand({ id: "open-call", name: t("command.openCall"), callback: () => void this.openCall() });
		this.addCommand({ id: "replay-session", name: t("command.replay"), callback: () => void this.replayShown() });
		this.addCommand({ id: "save-recap", name: t("command.saveRecap"), callback: () => this.pickRecap() });
		this.addCommand({ id: "refresh", name: t("command.refresh"), callback: () => void this.store.poll() });
		this.addCommand({ id: "toggle-demo", name: t("command.toggleDemo"), callback: () => void this.setDemo(!this.settings.demo) });
		this.addCommand({ id: "test-notification", name: t("command.testNotification"), callback: () => this.sendTestNotification() });

		this.statusBar = new StatusBar(this.addStatusBarItem(), this.store, () => void this.openBoard());
		this.notifier = new Notifier(this);
		this.registerEvent(
			this.store.on("changed", () => {
				this.statusBar?.render(this.settings.statusBar);
				this.notifier?.onSessionsChanged();
			}),
		);
		this.registerEvent(
			this.store.on("poll-failed", () => {
				// Views are re-derived after a failed poll too, so keep the status bar in step with the board.
				this.statusBar?.render(this.settings.statusBar);
				// Not onSessionsChanged(): a failed poll must not count toward alerts.
				this.notifier?.onPollFailed();
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (this.recapPaths.moved(oldPath, file.path)) void this.writeData();
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (this.recapPaths.deleted(file.path)) void this.writeData();
			}),
		);
		this.addSettingTab(new CompanionSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => this.store.start());
	}

	onunload() {
		this.store?.stop();
	}

	storeOptions(): StoreOptions {
		const s = this.settings;
		return {
			claudeDir: s.claudeDir,
			claudeDirsAuto: s.claudeDirsAuto,
			vaultPath: this.vaultPath,
			allProjects: s.allProjects,
			codex: codexEnabled(s),
			codexHome: s.codexHome,
			pollMs: s.pollMs,
			idleMinutes: s.idleMinutes,
			lookbackHours: s.lookbackHours,
			leadName: leadName(s),
			limits: { messageChars: s.storedMessageChars, resultChars: s.storedResultChars },
			demo: s.demo,
		};
	}

	/** Turn demo mode (#14) on or off. */
	async setDemo(on: boolean) {
		if (this.settings.demo === on) return;
		this.settings.demo = on;
		await this.saveSettings();
		new Notice(on ? t("notice.demoOn") : t("notice.demoOff"));
	}

	async loadSettings() {
		const { recapPaths, ...settings } = ((await this.loadData()) ?? {}) as Partial<CompanionSettings> & { recapPaths?: unknown };
		this.settings = Object.assign({}, DEFAULT_SETTINGS, settings);
		this.recapPaths = new RecapPaths(recapPaths);
	}

	async saveSettings() {
		await this.writeData();
		this.store.setOptions(this.storeOptions());
		this.statusBar?.render(this.settings.statusBar);
	}

	/** Remember where a session's recap note is, to find it again after it's moved (#143). */
	async rememberRecap(sessionId: string, path: string) {
		if (this.recapPaths.set(sessionId, path)) await this.writeData();
	}

	/** Write the plugin's data file: the settings, and where the recap notes are. */
	private async writeData() {
		await this.saveData({ ...this.settings, recapPaths: this.recapPaths.toJSON() });
	}

	/**
	 * Sample alert, using the newest real session if there is one so clicking it goes somewhere.
	 * With no sessions the sample has an empty id, so clicking it opens the call view unpinned
	 * (following the newest session) rather than pinning a session that doesn't exist.
	 */
	sendTestNotification() {
		const real = this.store.newestActive();
		const sample: SessionView = real
			? { ...real, reason: t("test.reason") }
			: {
					model: Object.assign(newSession("", "", "", DEFAULT_TEXT_LIMITS), { title: t("test.title") }),
					state: "needs-you",
					reason: t("test.reason"),
					indicators: { quiet: false, failures: 0, looping: false },
				};
		this.notifier?.alert(sample, true);
	}

	private async openView(type: string, where: "right" | "tab"): Promise<WorkspaceLeaf | null> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(type)[0] ?? null;
		if (!leaf) {
			leaf = where === "right" ? workspace.getRightLeaf(false) : workspace.getLeaf("tab");
			if (!leaf) return null;
			await leaf.setViewState({ type, active: true });
		}
		await workspace.revealLeaf(leaf);
		return leaf;
	}

	async openBoard() {
		await this.openView(BOARD_VIEW, "right");
	}

	/** Open the call view and replay a session from the start (#8). */
	async replaySession(sessionId: string) {
		const leaf = await this.openView(CALL_VIEW, "tab");
		if (leaf?.view instanceof CallView) await leaf.view.startReplay(sessionId);
	}

	/** Replay the session the call view shows. */
	private async replayShown() {
		const leaf = await this.openView(CALL_VIEW, "tab");
		const view = leaf?.view;
		if (!(view instanceof CallView)) return;
		const id = view.shownSessionId();
		if (id) await view.startReplay(id);
		else new Notice(t("notice.noReplay"));
	}

	/** Write a session's recap to a vault note (#9). */
	async saveRecap(sessionId: string) {
		await saveRecap(this, sessionId);
	}

	/** Choose a session to recap, the one the call view shows first. */
	private pickRecap() {
		if (!this.store.sessions().length) {
			new Notice(t("notice.noRecap"));
			return;
		}
		const view = this.app.workspace.getLeavesOfType(CALL_VIEW).map((l) => l.view).find((v): v is CallView => v instanceof CallView);
		new RecapSessionModal(this, view?.shownSessionId()).open();
	}

	/**
	 * Open the call view. With a session id, pin it to that session; an empty id unpins it, so
	 * the view follows the newest session. Without an id, leave the current pin alone.
	 */
	async openCall(sessionId?: string) {
		const leaf = await this.openView(CALL_VIEW, "tab");
		const view = leaf?.view;
		if (view instanceof CallView && sessionId !== undefined) view.showSession(sessionId || undefined);
	}
}
