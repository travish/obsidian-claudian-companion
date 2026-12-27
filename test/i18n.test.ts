import { afterEach, describe, expect, it } from "vitest";
import { LANGUAGES, language, setLanguage, t, tn } from "../src/i18n";
import { en } from "../src/i18n/en";
import { es } from "../src/i18n/es";
import { stateLabel } from "../src/data/types";
import { relTime } from "../src/ui/format";
import { testSummaryText } from "../src/data/testSummary";
import { DEFAULT_SETTINGS, leadName, settingDefinitions } from "../src/settingsDefs";

const placeholders = (s: string) => [...s.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)].map((m) => m[1]).sort();

afterEach(() => setLanguage("en"));

describe("choosing a language", () => {
	it("follows Obsidian's language code, then its base language, then English", () => {
		setLanguage("es");
		expect(language()).toBe("es");
		setLanguage("es-419");
		expect(language()).toBe("es");
		setLanguage("fr");
		expect(language()).toBe("en");
		setLanguage(undefined);
		expect(language()).toBe("en");
	});

	it("falls back to English for a key a translation leaves out", () => {
		LANGUAGES.xx = { "board.liveCall": "XX call" };
		try {
			setLanguage("xx");
			expect(t("board.liveCall")).toBe("XX call");
			expect(t("board.stopDemo")).toBe(en["board.stopDemo"]);
		} finally {
			delete LANGUAGES.xx;
		}
	});
});

describe("t and tn", () => {
	it("fills in named values and leaves unknown ones alone", () => {
		expect(t("plan.saved", { path: "Claude plans/A.md" })).toBe("Plan saved to Claude plans/A.md");
		expect(t("reason.permission")).toBe("Probably waiting for permission to use {tool}");
	});

	it("keeps template tags like {{title}} as they are", () => {
		expect(t("settings.recapTemplate.desc")).toContain("{{title}}");
	});

	it("picks the plural form for a count", () => {
		expect(tn("call.hidden", 1)).toBe("1 finished sub-agent hidden");
		expect(tn("call.hidden", 3)).toBe("3 finished sub-agents hidden");
		setLanguage("es");
		expect(tn("call.hidden", 1)).toBe("1 subagente terminado oculto");
		expect(tn("call.hidden", 0)).toBe("0 subagentes terminados ocultos");
	});
});

describe("the Spanish translation", () => {
	it("has every English string, and only those", () => {
		expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort());
	});

	it("every translation uses the same placeholders as English, and only English keys", () => {
		const base = (key: string) => key.replace(/_(zero|one|two|few|many|other)$/, "_other");
		for (const [code, messages] of Object.entries(LANGUAGES)) {
			for (const [key, text] of Object.entries(messages)) {
				const english = (en as Record<string, string>)[key] ?? (en as Record<string, string>)[base(key)];
				expect(english, `${code}: ${key} is not an English key`).toBeDefined();
				expect(placeholders(text ?? ""), `${code}: ${key}`).toEqual(placeholders(english));
			}
		}
	});

	it("shows on screen once Obsidian's language is Spanish", () => {
		setLanguage("es");
		expect(stateLabel("needs-you")).toBe("Te necesita");
		expect(relTime(0, 2 * 60_000)).toBe("hace 2 min");
		expect(testSummaryText({ runner: "vitest", unit: "tests", passed: 3, failed: 1, skipped: 0, failedFiles: 1 })).toBe(
			"vitest: 1 archivo falló · 1 fallaron · 3 pasaron",
		);
		const headings = settingDefinitions(() => {}).map((g) => ("heading" in g ? g.heading : undefined));
		expect(headings).toContain("Notificaciones");
	});
});

describe("the lead agent's name", () => {
	it("follows the language while it is the default, and keeps a chosen name", () => {
		setLanguage("es");
		expect(leadName(DEFAULT_SETTINGS)).toBe("Líder");
		expect(leadName({ leadName: "" })).toBe("Líder");
		expect(leadName({ leadName: "Ada" })).toBe("Ada");
	});
});
