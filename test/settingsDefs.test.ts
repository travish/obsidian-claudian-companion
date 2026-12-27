import { describe, expect, it, vi } from "vitest";
import type { SettingDefinitionItem } from "obsidian";
import { DEFAULT_SETTINGS, SettingKey, codexEnabled, settingDefinitions, settingValue, storedValue } from "../src/settingsDefs";

type Item = SettingDefinitionItem<SettingKey>;
type Leaf = Exclude<Item, { type: unknown }>;

/** The settings inside the groups, in order. */
function leaves(items: Item[]): Leaf[] {
	return items.flatMap((i) => ("type" in i ? (i.type === "page" ? [] : leaves((i.items ?? []))) : [i]));
}
const controlOf = (name: string) => {
	const leaf = leaves(settingDefinitions(() => {})).find((l) => l.name === name);
	if (!leaf || !("control" in leaf) || !leaf.control) throw new Error(`no control named ${name}`);
	return leaf.control;
};
const validate = (name: string, value: unknown) => (controlOf(name) as { validate?: (v: unknown) => unknown }).validate?.(value);

describe("declared settings (#110)", () => {
	it("declares every setting exactly once", () => {
		const keys = leaves(settingDefinitions(() => {})).flatMap((l) => ("control" in l && l.control ? [l.control.key] : []));
		expect([...keys].sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
	});

	it("keeps the settings tab's groups, in order", () => {
		const groups = settingDefinitions(() => {}).map((g) => ("type" in g && g.type !== "page" ? g.heading : "?"));
		expect(groups).toEqual([undefined, "Notifications", "Context gauge", "Plans", "Recaps", "Text limits"]);
	});

	it("gives every setting a name that search can find", () => {
		for (const l of leaves(settingDefinitions(() => {}))) expect(l.name.trim()).not.toBe("");
	});

	it("sends a test notification from its button", () => {
		const send = vi.fn();
		const button = leaves(settingDefinitions(send)).find((l) => l.name === "Test notification");
		const setting = {
			addButton(cb: (b: unknown) => void) {
				const b = { setButtonText: () => b, onClick: (f: () => void) => (f(), b) };
				cb(b);
				return setting;
			},
		};
		if (!button || !("render" in button) || !button.render) throw new Error("no button");
		button.render(setting as never, undefined as never);
		expect(send).toHaveBeenCalledOnce();
	});

	it("shows Codex sessions as on or off by Codex's folder until it's set", () => {
		const s = { ...DEFAULT_SETTINGS, codexHome: "Z:\\no\\such\\folder" };
		expect(settingValue(s, "codexSessions")).toBe(codexEnabled(s));
		expect(settingValue({ ...s, codexSessions: true }, "codexSessions")).toBe(true);
		expect(settingValue(s, "lookbackHours")).toBe(24);
	});

	it("stores what the old tab stored: a short lead name, trimmed times, whole-number limits", () => {
		expect(storedValue("leadName", "x".repeat(40))).toBe("x".repeat(24));
		expect(storedValue("quietStart", " 9:30 ")).toBe("9:30");
		expect(storedValue("quietEnd", "25:00")).toBeUndefined();
		expect(storedValue("feedPreviewChars", 120.7)).toBe(120);
		expect(storedValue("storedResultChars", "0")).toBe(0);
		expect(storedValue("feedPreviewLines", -1)).toBeUndefined();
		expect(storedValue("storedMessageChars", Number.NaN)).toBeUndefined();
		expect(storedValue("allProjects", true)).toBe(true);
		expect(storedValue("planFolder", "")).toBe("");
	});

	it("explains values it won't keep", () => {
		expect(validate("Quiet hours start", "22:00")).toBeUndefined();
		expect(validate("Quiet hours end", "7pm")).toMatch(/HH:MM/);
		expect(validate("Feed preview length", -5)).toMatch(/0 or more/);
		expect(validate("Context window overrides", "claude-opus-4-5 = 1m\n# a comment")).toBeUndefined();
		expect(validate("Context window overrides", "claude-opus-4-5 = 1m\nnonsense")).toBe("Can't read line 2.");
	});
});
