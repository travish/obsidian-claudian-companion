import { describe, expect, it } from "vitest";
import { contextUsage, contextWindow, normalizeModel, parseOverrides, parseTokens } from "../src/data/models";

describe("contextWindow", () => {
	it.each([
		["claude-opus-5-5", 1_000_000],
		["claude-sonnet-5-5", 1_000_000],
		["claude-haiku-5-5", 1_000_000],
		["claude-fable-5-2", 1_000_000],
		["claude-mythos-5-1", 1_000_000],
		["claude-opus-4-6", 1_000_000],
		["claude-sonnet-4-6", 1_000_000],
		["claude-opus-4-5", 200_000],
		["claude-opus-4-5-20251101", 200_000],
		["claude-sonnet-4-5-20250929", 200_000],
		["claude-haiku-4-5", 200_000],
		["claude-opus-4-20250514", 200_000],
		["claude-3-5-sonnet-20241022", 200_000],
		["some-future-model", 200_000],
	])("%s → %d", (model, window) => {
		expect(contextWindow(model)).toBe(window);
	});

	it("reads provider-prefixed ids and Claude Code's [1m] suffix", () => {
		expect(normalizeModel("global.anthropic.claude-fable-5-2")).toBe("claude-fable-5-2");
		expect(normalizeModel("anthropic.claude-haiku-4-5-v1:0")).toBe("claude-haiku-4-5");
		expect(normalizeModel("claude-sonnet-4-5@20250929")).toBe("claude-sonnet-4-5");
		expect(normalizeModel("claude-opus-4-5-20251101")).toBe("claude-opus-4-5");
		expect(normalizeModel("anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe("claude-sonnet-4-5");
		expect(normalizeModel("claude-sonnet-4-20250514[1m]")).toBe("claude-sonnet-4[1m]");
		expect(contextWindow("us.anthropic.claude-haiku-4-5")).toBe(200_000);
		expect(contextWindow("claude-sonnet-4-5[1m]")).toBe(1_000_000);
	});

	it("applies an override to the model's dated snapshots", () => {
		const { windows } = parseOverrides("claude-opus-4-5 = 1m");
		expect(contextUsage(150_000, "claude-opus-4-5-20251101", windows)).toMatchObject({ window: 1_000_000, percent: 15 });
	});

	it("prefers an override, matched after normalizing", () => {
		const { windows } = parseOverrides("Claude-Opus-5-5 = 400k");
		expect(contextWindow("anthropic.claude-opus-5-5", windows)).toBe(400_000);
	});
});

describe("contextUsage", () => {
	it("is undefined with no context yet", () => {
		expect(contextUsage(0, "claude-opus-5-5")).toBeUndefined();
	});

	it("colours amber above 70% and red above 90%", () => {
		expect(contextUsage(140_000, "claude-haiku-4-5")!.level).toBe("ok"); // exactly 70%
		expect(contextUsage(150_000, "claude-haiku-4-5")).toMatchObject({ level: "warn", percent: 75 });
		expect(contextUsage(190_000, "claude-haiku-4-5")).toMatchObject({ level: "danger", percent: 95 });
	});

	it("infers a 1M window when usage exceeds a 200K model's window", () => {
		expect(contextUsage(350_000, "claude-sonnet-4-5")).toMatchObject({ window: 1_000_000, percent: 35, level: "ok", inferredLarge: true });
	});

	it("trusts an explicit override even when usage exceeds it", () => {
		const { windows } = parseOverrides("claude-sonnet-4-5 = 200k");
		expect(contextUsage(250_000, "claude-sonnet-4-5", windows)).toMatchObject({ window: 200_000, percent: 100, level: "danger", inferredLarge: false });
	});
});

describe("parsing settings", () => {
	it("parses token amounts", () => {
		expect(parseTokens("200k")).toBe(200_000);
		expect(parseTokens("1M")).toBe(1_000_000);
		expect(parseTokens("1.5m")).toBe(1_500_000);
		expect(parseTokens("1,000,000")).toBe(1_000_000);
		expect(parseTokens("0")).toBeUndefined();
		expect(parseTokens("lots")).toBeUndefined();
	});

	it("parses override lines and reports the bad ones", () => {
		const { windows, badLines } = parseOverrides("# comment\n\nclaude-opus-4-5 = 1m\r\nclaude-haiku-4-5: 300k\nnonsense\nclaude-x = big");
		expect([...windows]).toEqual([["claude-opus-4-5", 1_000_000], ["claude-haiku-4-5", 300_000]]);
		expect(badLines).toEqual([5, 6]);
	});

	it("reads Bedrock ids, whose version suffix contains a colon", () => {
		const { windows, badLines } = parseOverrides("anthropic.claude-haiku-4-5-v1:0 = 400k\nanthropic.claude-opus-4-5-v1:0: 1m");
		expect(badLines).toEqual([]);
		expect([...windows]).toEqual([["claude-haiku-4-5", 400_000], ["claude-opus-4-5", 1_000_000]]);
		expect(contextUsage(100_000, "anthropic.claude-haiku-4-5-v1:0", windows)).toMatchObject({ window: 400_000, percent: 25 });
	});
});
