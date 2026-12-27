import type { SettingDefinitionControl, SettingDefinitionGroup, SettingDefinitionItem, SettingDefinitionRender } from "obsidian";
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

export type SettingKey = keyof CompanionSettings;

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

const LEAD_NAME_MAX = 24;
const NUMBER_KEYS = new Set<SettingKey>(["feedPreviewChars", "feedPreviewLines", "storedMessageChars", "storedResultChars"]);

/** The value a setting is shown with. "Show Codex sessions" shows its default when it was never set. */
export function settingValue(s: CompanionSettings, key: string): unknown {
	if (key === "codexSessions") return codexEnabled(s);
	return s[key as SettingKey];
}

/**
 * The value to store for a setting changed in the settings tab, or undefined to keep the stored one:
 * a lead name is cut to its length, times are trimmed, and text limits are whole numbers of 0 or more.
 */
export function storedValue(key: string, value: unknown): unknown {
	if (key === "leadName") return typeof value === "string" ? value.slice(0, LEAD_NAME_MAX) : undefined;
	if (key === "quietStart" || key === "quietEnd") return typeof value === "string" && parseClock(value) !== undefined ? value.trim() : undefined;
	if (NUMBER_KEYS.has(key as SettingKey)) {
		const n = Math.floor(Number(value));
		return Number.isFinite(n) && n >= 0 ? n : undefined;
	}
	return value;
}

const clockError = (v: string) => (parseClock(v) === undefined ? "Use 24-hour time as HH:MM, e.g. 22:00." : undefined);
const limitError = (v: number) => (Number.isFinite(v) && v >= 0 ? undefined : "Use a whole number, 0 or more.");
const overridesError = (v: string) => {
	const bad = parseOverrides(v).badLines;
	return bad.length ? `Can't read line ${bad.join(", ")}.` : undefined;
};

type Control = SettingDefinitionControl<SettingKey>;
type Group = SettingDefinitionGroup<SettingKey>;

const toggle = (key: SettingKey, name: string, desc?: string): Control => ({ name, desc, control: { type: "toggle", key } });
const text = (key: SettingKey, name: string, desc: string, placeholder?: string, validate?: (v: string) => string | undefined): Control => ({
	name,
	desc,
	control: { type: "text", key, placeholder, validate },
});
const slider = (key: SettingKey, name: string, desc: string | undefined, min: number, max: number, step: number): Control => ({
	name,
	desc,
	control: { type: "slider", key, min, max, step },
});
const limit = (key: SettingKey, name: string, desc: string): Control => ({
	name,
	desc: `${desc} 0 means no limit. Default ${String(DEFAULT_SETTINGS[key])}.`,
	control: { type: "number", key, min: 0, step: 1, validate: limitError },
});

/**
 * Every setting, in the groups and order of the settings tab. Obsidian 1.13 and later renders this and
 * indexes it for settings search; older versions draw the same list (see CompanionSettingTab.display).
 */
export function settingDefinitions(sendTestNotification: () => void): SettingDefinitionItem<SettingKey>[] {
	const testButton: SettingDefinitionRender = {
		name: "Test notification",
		desc: "Send a sample alert to check how notifications look on this device.",
		render: (setting) => {
			setting.addButton((b) => b.setButtonText("Send test").onClick(sendTestNotification));
		},
	};
	const groups: Group[] = [
		{
			type: "group",
			id: "general",
			items: [
				toggle("demo", "Demo mode", "Show a made-up session, played in a loop, instead of your sessions. No session folder is read while it's on, and it sends no alerts."),
				text("claudeDir", "Claude folder", "Where Claude Code keeps its data. Leave empty for $CLAUDE_CONFIG_DIR or ~/.claude.", "~/.claude"),
				toggle("allProjects", "Show sessions from every project", "Off: only sessions whose working folder is this vault (Claudian chats and CLI sessions started here)."),
				toggle(
					"codexSessions",
					"Show Codex sessions",
					"Also show sessions of OpenAI's Codex (which Claudian can run too) whose working folder is this vault. On by default when Codex's folder exists.",
				),
				text("codexHome", "Codex folder", "Where Codex keeps its data. Leave empty for $CODEX_HOME or ~/.codex.", "~/.codex"),
				slider("lookbackHours", "Look back (hours)", "Only sessions active within this window are loaded.", 1, 168, 1),
				toggle("followNewest", "Live call follows the newest session"),
				slider("idleMinutes", "Idle after (minutes)", "A session with no activity for this long is shown as idle.", 1, 30, 1),
				slider("pollMs", "Refresh interval (ms)", undefined, 500, 10000, 500),
				toggle("statusBar", "Status bar counts"),
				text("leadName", "Lead agent name", "What the main agent is called on the call.", DEFAULT_SETTINGS.leadName),
			],
		},
		{
			type: "group",
			heading: "Notifications",
			items: [
				toggle(
					"notifyEnabled",
					"Notify when a session needs you",
					"Shows a notice when an agent asks a question, wants a plan approved, is probably waiting for permission, or ends its turn with a question. Click it to open the live call.",
				),
				toggle("notifyDesktop", "Desktop notifications", "Also notify through your operating system when Obsidian isn't the focused window."),
				toggle("quietHoursEnabled", "Quiet hours", "No notifications between the start and end below (24-hour, local time). The status bar and board still update."),
				text("quietStart", "Quiet hours start", "When quiet hours begin, as HH:MM.", DEFAULT_SETTINGS.quietStart, clockError),
				text("quietEnd", "Quiet hours end", "When quiet hours end, as HH:MM.", DEFAULT_SETTINGS.quietEnd, clockError),
				testButton,
			],
		},
		{
			type: "group",
			heading: "Context gauge",
			items: [
				{
					name: "Context window overrides",
					desc:
						`One model per line as "model = tokens", e.g. "claude-opus-4-5 = 1m". Current models default to ${LARGE_WINDOW / 1_000_000}M tokens, ` +
						`older and unknown ones to ${DEFAULT_WINDOW / 1_000}k; past that, a 1M window is assumed. Lines starting with # are ignored.`,
					control: { type: "textarea", key: "contextWindows", placeholder: "claude-opus-4-5 = 1m", rows: 3, validate: overridesError },
				},
			],
		},
		{
			type: "group",
			heading: "Plans",
			items: [
				text(
					"planFolder",
					"Plan folder",
					`Where "Save as note" puts a session's plan, relative to the vault. Empty means the vault's top folder. Default "${DEFAULT_SETTINGS.planFolder}".`,
					DEFAULT_SETTINGS.planFolder,
				),
			],
		},
		{
			type: "group",
			heading: "Recaps",
			items: [
				text(
					"recapFolder",
					"Recap folder",
					`Where "Save recap as note" puts a new recap, relative to the vault. Empty means the vault's top folder. Saving again updates the session's recap note wherever it is. Default "${DEFAULT_SETTINGS.recapFolder}".`,
					DEFAULT_SETTINGS.recapFolder,
				),
				text(
					"recapTemplate",
					"Recap template",
					"A note to start new recaps from (optional). {{recap}} marks where the recap goes (else it goes at the end); {{title}}, {{date}}, {{time}} and {{session_id}} are filled in.",
					"Templates/Session recap",
				),
			],
		},
		{
			type: "group",
			heading: "Text limits",
			items: [
				limit("feedPreviewChars", "Feed preview length", "Characters shown for a collapsed line in the live call feed. Click a line to see the whole message."),
				limit("feedPreviewLines", "Feed preview lines", "Lines shown for a collapsed line in the live call feed."),
				limit(
					"storedMessageChars",
					"Stored message length",
					"Characters kept per message when reading transcripts; an expanded line shows at most this much. Changing it re-reads sessions.",
				),
				limit("storedResultChars", "Stored tool output length", "Characters kept per tool result (shared screen). Changing it re-reads sessions."),
			],
		},
	];
	return groups;
}
