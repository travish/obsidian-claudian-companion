import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("styles.css", () => {
	// The community directory's CSS lint warns about it: raise the selector's specificity instead.
	it("has no !important", () => {
		expect(css.match(/[^\n]*!\s*important[^\n]*/gi) ?? []).toEqual([]);
	});
});
