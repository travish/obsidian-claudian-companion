import { describe, expect, it } from "vitest";
// @ts-expect-error: plain ESM script without type declarations
import { dedupeNotes, parseShas } from "../.github/scripts/dedupe-changelog.mjs";

const MERGE = "d823e154efd7795f666a6cbd8a255b7327f07464";
const OWN = "cabe4b404bd3dcd8adf71a0040469465b27cb15d";
const url = "https://github.com/travish/obsidian-claudian-companion";

const notes = [
	"### Features",
	"",
	`* **call:** context gauge on agent tiles ([d823e15](${url}/commit/${MERGE}))`,
	`* **call:** context gauge on agent tiles ([cabe4b4](${url}/commit/${OWN})), closes [#4](${url}/issues/4)`,
	"",
].join("\n");

describe("dedupeNotes", () => {
	it("drops entries for merge commits and keeps the branch commit", () => {
		const { text, removed } = dedupeNotes(notes, new Set([MERGE]));
		expect(removed).toBe(1);
		expect(text).not.toContain(MERGE);
		expect(text).toContain(OWN);
		expect(text).toContain("### Features");
	});

	it("leaves text alone when no entry is a merge commit", () => {
		const { text, removed } = dedupeNotes(notes, new Set());
		expect(removed).toBe(0);
		expect(text).toBe(notes);
	});

	it("only touches changelog entries, not other lines that mention the SHA", () => {
		const other = `Compare: ${url}/commit/${MERGE})`;
		const { text, removed } = dedupeNotes(other, new Set([MERGE]));
		expect(removed).toBe(0);
		expect(text).toBe(other);
	});

	it("keeps Windows line endings intact on the remaining lines", () => {
		const crlf = notes.replace(/\n/g, "\r\n");
		const { text, removed } = dedupeNotes(crlf, new Set([MERGE]));
		expect(removed).toBe(1);
		expect(text).toContain(`${OWN})), closes [#4](${url}/issues/4)\r\n`);
	});
});

describe("parseShas", () => {
	it("reads full SHAs and ignores anything else", () => {
		const set = parseShas(`${MERGE}\n${OWN}\r\n\nnot-a-sha\nabc1234\n`);
		expect([...set]).toEqual([MERGE, OWN]);
	});
});
