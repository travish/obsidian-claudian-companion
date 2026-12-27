import { describe, expect, it } from "vitest";
import { BUILT_IN_NICKNAMES, assignNicknames, parseNicknames, subagentNames } from "../src/data/nicknames";
import { newAgent } from "../src/data/transcript";
import { DEFAULT_SETTINGS, storedValue, subagentNaming } from "../src/settingsDefs";
import type { Agent } from "../src/data/types";

function sub(id: string, name: string, type?: string, at = 0, nickname?: string): Agent {
	const a = newAgent(id, name, false);
	a.type = type;
	a.firstActivity = at;
	a.nickname = nickname;
	return a;
}

const lead = newAgent("main", "Lead", true);
const agents = [lead, sub("a1", "Find the config loader", "Explore", 1), sub("a2", "Review the parser changes", "general-purpose", 2), sub("a3", "Plan the migration", undefined, 3)];

describe("sub-agent names", () => {
	it("shows the task description by default, as before", () => {
		expect(subagentNaming(DEFAULT_SETTINGS)).toBe("description");
		const names = subagentNames(agents, "description", []);
		expect(names.get("a1")).toBe("Find the config loader");
		expect(names.has("main")).toBe(false);
	});

	it("shows the agent type, or the description when there is none", () => {
		const names = subagentNames(agents, "type", []);
		expect([names.get("a1"), names.get("a2"), names.get("a3")]).toEqual(["Explore", "general-purpose", "Plan the migration"]);
	});

	it("gives each agent its own nickname from the built-in list, the same every time", () => {
		const first = subagentNames(agents, "nickname", []);
		const again = subagentNames([...agents].reverse(), "nickname", []);
		expect(again).toEqual(first);
		const picked = [...first.values()];
		expect(new Set(picked).size).toBe(3);
		for (const n of picked) expect(BUILT_IN_NICKNAMES).toContain(n);
	});

	it("keeps an agent's nickname when more agents join later", () => {
		const before = assignNicknames(agents, []);
		const after = assignNicknames([...agents, sub("a4", "Write the tests", undefined, 4), sub("a5", "Check the docs", undefined, 5)], []);
		for (const id of ["a1", "a2", "a3"]) expect(after.get(id)).toBe(before.get(id));
	});

	it("uses the user's list, and numbers the names once it runs out", () => {
		const names = assignNicknames(agents, ["Ada", "Grace"]);
		expect([...names.values()].filter((n) => n.endsWith(" 2"))).toHaveLength(1);
		expect(new Set(names.values()).size).toBe(3);
		for (const n of names.values()) expect(n).toMatch(/^(Ada|Grace)( 2)?$/);
	});

	it("prefers a nickname the agent came with (Codex)", () => {
		const names = assignNicknames([sub("c1", "task", "worker", 1, "Euclid"), sub("c2", "task", "worker", 2)], []);
		expect(names.get("c1")).toBe("Euclid");
		expect(names.get("c2")).not.toBe("Euclid");
	});
});

describe("nickname settings", () => {
	it("reads a list by line or comma, skipping blanks, repeats and comments", () => {
		expect(parseNicknames("Ada, Grace\n# mine\n\nLinus\nada")).toEqual(["Ada", "Grace", "Linus"]);
	});

	it("only stores one of the naming choices", () => {
		expect(storedValue("subagentNames", "nickname")).toBe("nickname");
		expect(storedValue("subagentNames", "emoji")).toBeUndefined();
		expect(subagentNaming({ subagentNames: "bogus" as never })).toBe("description");
	});
});

describe("nicknames for agents not active yet", () => {
	it("don't take a name from an agent already shown, and don't move it once they act", () => {
		// Two names, so every id hashes onto one of them: find a new id that hashes to the active agent's name.
		const list = ["Ada", "Grace"];
		const active = sub("active", "Shown already", undefined, 100);
		const shown = assignNicknames([active], list).get("active")!;
		let id = "";
		for (let i = 0; !id; i++) if (assignNicknames([sub(`new${i}`, "x", undefined, 1)], list).get(`new${i}`) === shown) id = `new${i}`;

		const spawned = sub(id, "Just started", undefined, 0);
		const before = assignNicknames([active, spawned], list);
		expect(before.get("active")).toBe(shown);
		expect(before.get(id)).not.toBe(shown);

		spawned.firstActivity = 200;
		const after = assignNicknames([active, spawned], list);
		expect(after.get("active")).toBe(shown);
		expect(after.get(id)).toBe(before.get(id));
	});
});
