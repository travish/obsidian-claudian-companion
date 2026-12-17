import { FileSystemAdapter, Plugin, WorkspaceLeaf } from "obsidian";
import { SessionStore, StoreOptions } from "./data/store";
import { CompanionSettingTab, CompanionSettings, DEFAULT_SETTINGS } from "./settings";
import { StatusBar } from "./ui/StatusBar";
import { BoardView } from "./views/BoardView";
import { CallView } from "./views/CallView";
import { BOARD_VIEW, CALL_VIEW } from "./views/shared";

export default class ClaudianCompanionPlugin extends Plugin {
	settings!: CompanionSettings;
	store!: SessionStore;
	vaultPath = "";
	private statusBar?: StatusBar;

	async onload() {
		await this.loadSettings();
		const adapter = this.app.vault.adapter;
		this.vaultPath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";

		this.store = new SessionStore(this.storeOptions());
		this.registerView(BOARD_VIEW, (leaf) => new BoardView(leaf, this));
		this.registerView(CALL_VIEW, (leaf) => new CallView(leaf, this));

		this.addRibbonIcon("users", "Claudian Companion: live call", () => void this.openCall());
		this.addCommand({ id: "open-board", name: "Open sessions board", callback: () => void this.openBoard() });
		this.addCommand({ id: "open-call", name: "Open live call", callback: () => void this.openCall() });
		this.addCommand({ id: "refresh", name: "Refresh sessions now", callback: () => void this.store.poll() });

		this.statusBar = new StatusBar(this.addStatusBarItem(), this.store, () => void this.openBoard());
		this.registerEvent(this.store.on("changed", () => this.statusBar?.render(this.settings.statusBar)));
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
			vaultPath: this.vaultPath,
			allProjects: s.allProjects,
			pollMs: s.pollMs,
			idleMinutes: s.idleMinutes,
			lookbackHours: s.lookbackHours,
			leadName: s.leadName,
			limits: { messageChars: s.storedMessageChars, resultChars: s.storedResultChars },
		};
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.store.setOptions(this.storeOptions());
		this.statusBar?.render(this.settings.statusBar);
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

	/** Open the call view; with a session id, pin it to that session. */
	async openCall(sessionId?: string) {
		const leaf = await this.openView(CALL_VIEW, "tab");
		const view = leaf?.view;
		if (view instanceof CallView && sessionId) view.showSession(sessionId);
	}
}
