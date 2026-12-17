import { App, PluginSettingTab, Setting } from "obsidian";
import type ClaudianCompanionPlugin from "./main";

export interface CompanionSettings {
	claudeDir: string;
	allProjects: boolean;
	followNewest: boolean;
	pollMs: number;
	idleMinutes: number;
	lookbackHours: number;
	statusBar: boolean;
	leadName: string;
	/** Collapsed feed line: max characters (0 = no limit). */
	feedPreviewChars: number;
	/** Collapsed feed line: max visible lines (0 = no limit). */
	feedPreviewLines: number;
	/** Text kept per message when reading transcripts (0 = no limit). */
	storedMessageChars: number;
	/** Text kept per tool result when reading transcripts (0 = no limit). */
	storedResultChars: number;
}

type NumericKey = "feedPreviewChars" | "feedPreviewLines" | "storedMessageChars" | "storedResultChars";

export const DEFAULT_SETTINGS: CompanionSettings = {
	claudeDir: "",
	allProjects: false,
	followNewest: true,
	pollMs: 2000,
	idleMinutes: 3,
	lookbackHours: 24,
	statusBar: true,
	leadName: "Lead",
	feedPreviewChars: 300,
	feedPreviewLines: 3,
	storedMessageChars: 2000,
	storedResultChars: 6000,
};

export class CompanionSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: ClaudianCompanionPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;
		const save = async () => this.plugin.saveSettings();

		new Setting(containerEl)
			.setName("Claude folder")
			.setDesc("Where Claude Code keeps its data. Leave empty for $CLAUDE_CONFIG_DIR or ~/.claude.")
			.addText((t) =>
				t.setPlaceholder("~/.claude").setValue(s.claudeDir).onChange(async (v) => {
					s.claudeDir = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Show sessions from every project")
			.setDesc("Off: only sessions whose working folder is this vault (Claudian chats and CLI sessions started here).")
			.addToggle((t) =>
				t.setValue(s.allProjects).onChange(async (v) => {
					s.allProjects = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Look back (hours)")
			.setDesc("Only sessions active within this window are loaded.")
			.addSlider((sl) =>
				sl.setLimits(1, 168, 1).setValue(s.lookbackHours).setDynamicTooltip().onChange(async (v) => {
					s.lookbackHours = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Live call follows the newest session")
			.addToggle((t) =>
				t.setValue(s.followNewest).onChange(async (v) => {
					s.followNewest = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Idle after (minutes)")
			.setDesc("A session with no activity for this long is shown as idle.")
			.addSlider((sl) =>
				sl.setLimits(1, 30, 1).setValue(s.idleMinutes).setDynamicTooltip().onChange(async (v) => {
					s.idleMinutes = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Refresh interval (ms)")
			.addSlider((sl) =>
				sl.setLimits(500, 10000, 500).setValue(s.pollMs).setDynamicTooltip().onChange(async (v) => {
					s.pollMs = v;
					await save();
				}),
			);
		new Setting(containerEl).setName("Status bar counts").addToggle((t) =>
			t.setValue(s.statusBar).onChange(async (v) => {
				s.statusBar = v;
				await save();
			}),
		);
		new Setting(containerEl)
			.setName("Lead agent name")
			.setDesc("What the main agent is called on the call.")
			.addText((t) =>
				t.setValue(s.leadName).onChange(async (v) => {
					s.leadName = v.slice(0, 24);
					await save();
				}),
			);

		new Setting(containerEl).setName("Text limits").setHeading();
		const num = (name: string, desc: string, key: NumericKey) =>
			new Setting(containerEl)
				.setName(name)
				.setDesc(`${desc} 0 means no limit. Default ${DEFAULT_SETTINGS[key]}.`)
				.addText((t) => {
					t.inputEl.type = "number";
					t.inputEl.min = "0";
					t.setValue(String(s[key])).onChange(async (v) => {
						const n = Math.floor(Number(v));
						if (!Number.isFinite(n) || n < 0) return;
						s[key] = n;
						await save();
					});
				});
		num("Feed preview length", "Characters shown for a collapsed line in the live call feed. Click a line to see the whole message.", "feedPreviewChars");
		num("Feed preview lines", "Lines shown for a collapsed line in the live call feed.", "feedPreviewLines");
		num("Stored message length", "Characters kept per message when reading transcripts; an expanded line shows at most this much. Changing it re-reads sessions.", "storedMessageChars");
		num("Stored tool output length", "Characters kept per tool result (shared screen). Changing it re-reads sessions.", "storedResultChars");
	}
}
