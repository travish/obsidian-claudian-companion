import { t } from "./i18n";
import type { SubagentNaming } from "./data/nicknames";
import type { SettingDefinitionControl, SettingDefinitionGroup, SettingDefinitionItem, SettingDefinitionRender } from "obsidian";
import { parseClock } from "./data/needsYou";
import { DEFAULT_WINDOW, LARGE_WINDOW, parseOverrides } from "./data/models";
import { codexFolderExists } from "./data/codex";

export interface CompanionSettings {
	/** Claude config folders, one per line (#18); empty: $CLAUDE_CONFIG_DIR or ~/.claude. */
	claudeDir: string;
	/** Also read `~/.claude-*` folders that hold a Claude config. */
	claudeDirsAuto: boolean;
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
	/** What sub-agents are called on the call (#17). */
	subagentNames: SubagentNaming;
	/** The user's nicknames, one per line or comma-separated; empty: the built-in list. */
	nicknames: string;
	/** Vault folder of images to use as avatars on the call (#16); empty: the built-in avatars. */
	avatarFolder: string;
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
	claudeDirsAuto: false,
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
	subagentNames: "description",
	nicknames: "",
	avatarFolder: "",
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
/**
 * The lead agent's name on screen. The stored default ("Lead") and an empty name show the name in
 * the current language, so the default follows Obsidian's language.
 */
export function leadName(s: Pick<CompanionSettings, "leadName">): string {
	const name = s.leadName.trim();
	return !name || name === DEFAULT_SETTINGS.leadName ? t("call.lead") : name;
}

/** The sub-agent naming setting, or the default when the stored value isn't one of the choices. */
export function subagentNaming(s: Pick<CompanionSettings, "subagentNames">): SubagentNaming {
	return s.subagentNames === "type" || s.subagentNames === "nickname" ? s.subagentNames : "description";
}

export function storedValue(key: string, value: unknown): unknown {
	if (key === "subagentNames") return value === "description" || value === "type" || value === "nickname" ? value : undefined;
	if (key === "leadName") return typeof value === "string" ? value.slice(0, LEAD_NAME_MAX) : undefined;
	if (key === "quietStart" || key === "quietEnd") return typeof value === "string" && parseClock(value) !== undefined ? value.trim() : undefined;
	if (NUMBER_KEYS.has(key as SettingKey)) {
		const n = Math.floor(Number(value));
		return Number.isFinite(n) && n >= 0 ? n : undefined;
	}
	return value;
}

const clockError = (v: string) => (parseClock(v) === undefined ? t("settings.clockError") : undefined);
const limitError = (v: number) => (Number.isFinite(v) && v >= 0 ? undefined : t("settings.limitError"));
const overridesError = (v: string) => {
	const bad = parseOverrides(v).badLines;
	return bad.length ? t("settings.overridesError", { lines: bad.join(", ") }) : undefined;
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
	desc: t("settings.limitSuffix", { desc, default: String(DEFAULT_SETTINGS[key]) }),
	control: { type: "number", key, min: 0, step: 1, validate: limitError },
});

/**
 * Every setting, in the groups and order of the settings tab. Obsidian 1.13 and later renders this and
 * indexes it for settings search; older versions draw the same list (see CompanionSettingTab.display).
 */
export function settingDefinitions(sendTestNotification: () => void): SettingDefinitionItem<SettingKey>[] {
	const testButton: SettingDefinitionRender = {
		name: t("settings.test"),
		desc: t("settings.test.desc"),
		render: (setting) => {
			setting.addButton((b) => b.setButtonText(t("settings.test.button")).onClick(sendTestNotification));
		},
	};
	const groups: Group[] = [
		{
			type: "group",
			id: "general",
			items: [
				toggle("demo", t("settings.demo"), t("settings.demo.desc")),
				{
					name: t("settings.claudeDir"),
					desc: t("settings.claudeDir.desc"),
					control: { type: "textarea", key: "claudeDir", placeholder: "~/.claude\n~/.claude-work", rows: 2 },
				},
				toggle("claudeDirsAuto", t("settings.claudeDirsAuto"), t("settings.claudeDirsAuto.desc")),
				toggle("allProjects", t("settings.allProjects"), t("settings.allProjects.desc")),
				toggle(
					"codexSessions",
					t("settings.codexSessions"),
					t("settings.codexSessions.desc"),
				),
				text("codexHome", t("settings.codexHome"), t("settings.codexHome.desc"), "~/.codex"),
				slider("lookbackHours", t("settings.lookback"), t("settings.lookback.desc"), 1, 168, 1),
				toggle("followNewest", t("settings.followNewest")),
				slider("idleMinutes", t("settings.idle"), t("settings.idle.desc"), 1, 30, 1),
				slider("pollMs", t("settings.poll"), undefined, 500, 10000, 500),
				toggle("statusBar", t("settings.statusBar")),
				text("leadName", t("settings.leadName"), t("settings.leadName.desc"), t("call.lead")),
				{
					name: t("settings.subagentNames"),
					desc: t("settings.subagentNames.desc"),
					control: {
						type: "dropdown",
						key: "subagentNames",
						options: {
							description: t("settings.subagentNames.description"),
							type: t("settings.subagentNames.type"),
							nickname: t("settings.subagentNames.nickname"),
						},
					},
				},
				{
					name: t("settings.nicknames"),
					desc: t("settings.nicknames.desc"),
					control: { type: "textarea", key: "nicknames", placeholder: "Ada, Grace, Linus", rows: 3 },
				},
				{
					name: t("settings.avatarFolder"),
					desc: t("settings.avatarFolder.desc"),
					control: { type: "folder", key: "avatarFolder", placeholder: t("settings.avatarFolder.placeholder") },
				},
			],
		},
		{
			type: "group",
			heading: t("settings.notifications"),
			items: [
				toggle(
					"notifyEnabled",
					t("settings.notify"),
					t("settings.notify.desc"),
				),
				toggle("notifyDesktop", t("settings.desktop"), t("settings.desktop.desc")),
				toggle("quietHoursEnabled", t("settings.quiet"), t("settings.quiet.desc")),
				text("quietStart", t("settings.quietStart"), t("settings.quietStart.desc"), DEFAULT_SETTINGS.quietStart, clockError),
				text("quietEnd", t("settings.quietEnd"), t("settings.quietEnd.desc"), DEFAULT_SETTINGS.quietEnd, clockError),
				testButton,
			],
		},
		{
			type: "group",
			heading: t("settings.contextGauge"),
			items: [
				{
					name: t("settings.overrides"),
					desc: t("settings.overrides.desc", { large: LARGE_WINDOW / 1_000_000, small: DEFAULT_WINDOW / 1_000 }),
					control: { type: "textarea", key: "contextWindows", placeholder: "claude-opus-4-5 = 1m", rows: 3, validate: overridesError },
				},
			],
		},
		{
			type: "group",
			heading: t("settings.plans"),
			items: [
				text(
					"planFolder",
					t("settings.planFolder"),
					t("settings.planFolder.desc", { default: DEFAULT_SETTINGS.planFolder }),
					DEFAULT_SETTINGS.planFolder,
				),
			],
		},
		{
			type: "group",
			heading: t("settings.recaps"),
			items: [
				text(
					"recapFolder",
					t("settings.recapFolder"),
					t("settings.recapFolder.desc", { default: DEFAULT_SETTINGS.recapFolder }),
					DEFAULT_SETTINGS.recapFolder,
				),
				text(
					"recapTemplate",
					t("settings.recapTemplate"),
					t("settings.recapTemplate.desc"),
					t("settings.recapTemplate.placeholder"),
				),
			],
		},
		{
			type: "group",
			heading: t("settings.textLimits"),
			items: [
				limit("feedPreviewChars", t("settings.feedChars"), t("settings.feedChars.desc")),
				limit("feedPreviewLines", t("settings.feedLines"), t("settings.feedLines.desc")),
				limit(
					"storedMessageChars",
					t("settings.messageChars"),
					t("settings.messageChars.desc"),
				),
				limit("storedResultChars", t("settings.resultChars"), t("settings.resultChars.desc")),
			],
		},
	];
	return groups;
}
