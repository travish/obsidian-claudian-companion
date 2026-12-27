import { App, PluginSettingTab, Setting } from "obsidian";
import type ClaudianCompanionPlugin from "./main";
import { parseClock } from "./data/needsYou";
import { DEFAULT_WINDOW, LARGE_WINDOW, parseOverrides } from "./data/models";
import { codexFolderExists } from "./data/codex";

export interface CompanionSettings {
	claudeDir: string;
	allProjects: boolean;
	/** Read Codex sessions too. Unset: on when Codex's folder exists. */
	codexSessions: boolean | null;
	/** Codex's folder ("" for $CODEX_HOME or ~/.codex). */
	codexHome: string;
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
	/** Alert when a session starts needing you. */
	notifyEnabled: boolean;
	/** Also send a desktop notification when Obsidian isn't focused. */
	notifyDesktop: boolean;
	quietHoursEnabled: boolean;
	/** "HH:MM", local time. */
	quietStart: string;
	quietEnd: string;
	/** Context window overrides, one `model = tokens` per line (see data/models.ts). */
	contextWindows: string;
	/** Vault folder that "Save as note" writes plans to. */
	planFolder: string;
	/** Vault folder that new session recaps go to. */
	recapFolder: string;
	/** Note used as the template for new recaps (empty: none). */
	recapTemplate: string;
	/** Show the demo session instead of real sessions (#14). */
	demo: boolean;
}

type NumericKey = "feedPreviewChars" | "feedPreviewLines" | "storedMessageChars" | "storedResultChars";

export const DEFAULT_SETTINGS: CompanionSettings = {
	claudeDir: "",
	allProjects: false,
	codexSessions: null,
	codexHome: "",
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
	notifyEnabled: true,
	notifyDesktop: true,
	quietHoursEnabled: false,
	quietStart: "22:00",
	quietEnd: "07:00",
	contextWindows: "",
	planFolder: "Claude plans",
	recapFolder: "Claude recaps",
	recapTemplate: "",
	demo: false,
};

/** Whether Codex sessions are read: the setting, or by default whether Codex's folder exists. */
export function codexEnabled(s: Pick<CompanionSettings, "codexSessions" | "codexHome">): boolean {
	return s.codexSessions ?? codexFolderExists(s.codexHome);
}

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
			.setName("Demo mode")
			.setDesc("Show a made-up session, played in a loop, instead of your sessions. No session folder is read while it's on, and it sends no alerts.")
			.addToggle((t) =>
				t.setValue(s.demo).onChange(async (v) => {
					s.demo = v;
					await save();
				}),
			);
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
			.setName("Show Codex sessions")
			.setDesc("Also show sessions of OpenAI's Codex (which Claudian can run too) whose working folder is this vault. On by default when Codex's folder exists.")
			.addToggle((t) =>
				t.setValue(codexEnabled(s)).onChange(async (v) => {
					s.codexSessions = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Codex folder")
			.setDesc("Where Codex keeps its data. Leave empty for $CODEX_HOME or ~/.codex.")
			.addText((t) =>
				t.setPlaceholder("~/.codex").setValue(s.codexHome).onChange(async (v) => {
					s.codexHome = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Look back (hours)")
			.setDesc("Only sessions active within this window are loaded.")
			.addSlider((sl) =>
				sl.setLimits(1, 168, 1).setValue(s.lookbackHours).onChange(async (v) => {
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
				sl.setLimits(1, 30, 1).setValue(s.idleMinutes).onChange(async (v) => {
					s.idleMinutes = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Refresh interval (ms)")
			.addSlider((sl) =>
				sl.setLimits(500, 10000, 500).setValue(s.pollMs).onChange(async (v) => {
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

		new Setting(containerEl).setName("Notifications").setHeading();
		new Setting(containerEl)
			.setName("Notify when a session needs you")
			.setDesc("Shows a notice when an agent asks a question, wants a plan approved, is probably waiting for permission, or ends its turn with a question. Click it to open the live call.")
			.addToggle((t) =>
				t.setValue(s.notifyEnabled).onChange(async (v) => {
					s.notifyEnabled = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Desktop notifications")
			.setDesc("Also notify through your operating system when Obsidian isn't the focused window.")
			.addToggle((t) =>
				t.setValue(s.notifyDesktop).onChange(async (v) => {
					s.notifyDesktop = v;
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Quiet hours")
			.setDesc("No notifications between these times (24-hour, local time). The status bar and board still update.")
			.addToggle((t) =>
				t.setValue(s.quietHoursEnabled).onChange(async (v) => {
					s.quietHoursEnabled = v;
					await save();
				}),
			)
			.addText((t) => {
				t.setPlaceholder("22:00").setValue(s.quietStart).onChange(async (v) => {
					if (parseClock(v) === undefined) return;
					s.quietStart = v.trim();
					await save();
				});
				t.inputEl.size = 5;
				t.inputEl.setAttr("aria-label", "Quiet hours start");
			})
			.addText((t) => {
				t.setPlaceholder("07:00").setValue(s.quietEnd).onChange(async (v) => {
					if (parseClock(v) === undefined) return;
					s.quietEnd = v.trim();
					await save();
				});
				t.inputEl.size = 5;
				t.inputEl.setAttr("aria-label", "Quiet hours end");
			});
		new Setting(containerEl)
			.setName("Test notification")
			.setDesc("Send a sample alert to check how notifications look on this device.")
			.addButton((b) => b.setButtonText("Send test").onClick(() => this.plugin.sendTestNotification()));

		new Setting(containerEl).setName("Context gauge").setHeading();
		const ctxSetting = new Setting(containerEl).setName("Context window overrides");
		const describe = (text: string) => {
			const bad = parseOverrides(text).badLines;
			ctxSetting.setDesc(
				createFragment((f) => {
					f.appendText(
						`One model per line as "model = tokens", e.g. "claude-opus-4-5 = 1m". Current models default to ${LARGE_WINDOW / 1_000_000}M tokens, ` +
							`older and unknown ones to ${DEFAULT_WINDOW / 1_000}k; past that, a 1M window is assumed. Lines starting with # are ignored.`,
					);
					if (bad.length) f.createDiv({ cls: "mod-warning", text: `Can't read line ${bad.join(", ")}.` });
				}),
			);
		};
		describe(this.plugin.settings.contextWindows);
		ctxSetting.addTextArea((t) => {
			t.setPlaceholder("claude-opus-4-5 = 1m")
				.setValue(this.plugin.settings.contextWindows)
				.onChange(async (v) => {
					this.plugin.settings.contextWindows = v;
					describe(v);
					await this.plugin.saveSettings();
				});
			t.inputEl.rows = 3;
			t.inputEl.setAttr("aria-label", "Context window overrides");
		});

		new Setting(containerEl).setName("Plans").setHeading();
		new Setting(containerEl)
			.setName("Plan folder")
			.setDesc(`Where "Save as note" puts a session's plan, relative to the vault. Empty means the vault's top folder. Default "${DEFAULT_SETTINGS.planFolder}".`)
			.addText((t) =>
				t
					.setPlaceholder(DEFAULT_SETTINGS.planFolder)
					.setValue(s.planFolder)
					.onChange(async (v) => {
						s.planFolder = v;
						await save();
					}),
			);

		new Setting(containerEl).setName("Recaps").setHeading();
		new Setting(containerEl)
			.setName("Recap folder")
			.setDesc(
				`Where "Save recap as note" puts a new recap, relative to the vault. Empty means the vault's top folder. Saving again updates the session's recap note wherever it is. Default "${DEFAULT_SETTINGS.recapFolder}".`,
			)
			.addText((t) =>
				t
					.setPlaceholder(DEFAULT_SETTINGS.recapFolder)
					.setValue(s.recapFolder)
					.onChange(async (v) => {
						s.recapFolder = v;
						await save();
					}),
			);
		new Setting(containerEl)
			.setName("Recap template")
			.setDesc(
				"A note to start new recaps from (optional). {{recap}} marks where the recap goes (else it goes at the end); {{title}}, {{date}}, {{time}} and {{session_id}} are filled in.",
			)
			.addText((t) =>
				t
					.setPlaceholder("Templates/Session recap")
					.setValue(s.recapTemplate)
					.onChange(async (v) => {
						s.recapTemplate = v;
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
