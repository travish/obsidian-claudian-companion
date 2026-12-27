import { describe, expect, it } from "vitest";
import { applyRecord, newSession } from "../src/data/transcript";
import { testSummary, testSummaryText } from "../src/data/testSummary";
import { IMAGES_KEPT, MAX_IMAGE_CHARS, imageDataUrl, safeUrl, webInfo, webSearchFromText } from "../src/data/toolResults";
import { browserAction, isBrowserTool } from "../src/views/screen/browser";
import { callKey, rendererFor, renderToolBody } from "../src/views/screen";
import { answersOf, questionsOf } from "../src/views/screen/question";

const ts = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s)).toISOString();
const use = (id: string, name: string, input: Record<string, unknown>, s = 0) => ({
	type: "assistant", timestamp: ts(s), message: { id: "m" + id, content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, content: unknown, s: number, toolUseResult?: Record<string, unknown>) => ({
	type: "user", timestamp: ts(s), toolUseResult, message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
});
const png = (data = "iVBORw0KGgo=") => [{ type: "image", source: { type: "base64", media_type: "image/png", data } }];

describe("test run summaries", () => {
	it("reads vitest's totals", () => {
		const out = " Test Files  14 passed (14)\n      Tests  112 passed (112)\n   Start at  10:00:00\n";
		expect(testSummary(out)).toEqual({ runner: "vitest", passed: 112, failed: 0, skipped: 0, unit: "tests" });
	});

	it("reads vitest failures and skips, through colour codes, using the last run", () => {
		const first = "      Tests  1 failed | 10 passed (11)\n";
		const second = "\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[31m2 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m110 passed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[33m1 skipped\x1b[39m\x1b[90m (113)\x1b[39m\n";
		expect(testSummary(first + second)).toMatchObject({ runner: "vitest", passed: 110, failed: 2, skipped: 1 });
	});

	it("reads jest's totals", () => {
		const out = "Test Suites: 1 failed, 3 passed, 4 total\nTests:       1 failed, 2 skipped, 10 passed, 13 total\nSnapshots:   0 total\n";
		expect(testSummary(out)).toMatchObject({ runner: "jest", passed: 10, failed: 1, skipped: 2 });
	});

	it("reads pytest's closing line, counting errors as failures", () => {
		const out = "tests/test_a.py ..F.\n=========== 1 failed, 10 passed, 1 skipped, 2 errors in 0.52s ===========\n";
		expect(testSummary(out)).toMatchObject({ runner: "pytest", passed: 10, failed: 3, skipped: 1 });
		expect(testSummary("============================== 5 passed in 0.12s ==============================\r\n")).toMatchObject({ runner: "pytest", passed: 5, failed: 0 });
	});

	it("adds up cargo's per-binary results", () => {
		const out = "test result: ok. 10 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out\n\ntest result: FAILED. 3 passed; 2 failed; 0 ignored; 0 measured\n";
		expect(testSummary(out)).toMatchObject({ runner: "cargo", passed: 13, failed: 2, skipped: 1 });
	});

	it("reads go test: tests with -v, else packages", () => {
		const verbose = "=== RUN   TestA\n--- PASS: TestA (0.00s)\n=== RUN   TestB\n    --- PASS: TestB/sub (0.00s)\n--- FAIL: TestB (0.01s)\nFAIL\nFAIL\texample.com/x\t0.02s\n";
		expect(testSummary(verbose)).toMatchObject({ runner: "go test", passed: 1, failed: 1, unit: "tests" });
		const quiet = "ok  \texample.com/a\t0.01s\nok  \texample.com/b\t(cached)\n?   \texample.com/c\t[no test files]\nFAIL\texample.com/d [build failed]\n";
		expect(testSummary(quiet)).toMatchObject({ runner: "go test", passed: 2, failed: 1, unit: "packages" });
	});

	it("reads mocha's totals", () => {
		expect(testSummary("  12 passing (40ms)\n  1 pending\n  2 failing\n")).toMatchObject({ runner: "mocha", passed: 12, failed: 2, skipped: 1 });
	});

	it("finds nothing in ordinary output", () => {
		expect(testSummary("Compiled 3 files\nTests: see docs\n")).toBeUndefined();
		expect(testSummary(" Test Files  2 passed (2)\n")).toBeUndefined();
		expect(testSummary(undefined)).toBeUndefined();
	});

	it("writes failures first and leaves out zero counts", () => {
		expect(testSummaryText({ runner: "vitest", passed: 110, failed: 2, skipped: 1, unit: "tests" })).toBe("vitest: 2 failed · 110 passed · 1 skipped");
		expect(testSummaryText({ runner: "go test", passed: 3, failed: 0, skipped: 0, unit: "packages" })).toBe("go test: 3 passed (packages)");
	});

	it("finds the summary even when the kept result is clipped", () => {
		const m = newSession("s", "f", "d", { messageChars: 2000, resultChars: 100 });
		applyRecord(m, use("t1", "Bash", { command: "npm test" }));
		applyRecord(m, result("t1", "x".repeat(5000) + "\n      Tests  3 failed | 9 passed (12)\n", 4));
		const call = m.tools.get("t1")!;
		expect(call.result!.length).toBeLessThan(200);
		expect(call.tests).toMatchObject({ passed: 9, failed: 3 });
	});

	it("only looks for test summaries in shell output", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "Read", { file_path: "/notes/log.md" }));
		applyRecord(m, result("t1", "      Tests  1 passed (1)\n", 1));
		expect(m.tools.get("t1")!.tests).toBeUndefined();
	});
});

describe("images in tool results", () => {
	it("keeps the image of a Read result", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "Read", { file_path: "C:\\tmp\\shot.png" }));
		applyRecord(m, result("t1", png(), 1));
		const call = m.tools.get("t1")!;
		expect(call.image).toEqual({ mediaType: "image/png", data: "iVBORw0KGgo=" });
		expect(call.result).toBe("[image]");
		expect(imageDataUrl(call.image!)).toBe("data:image/png;base64,iVBORw0KGgo=");
	});

	it("refuses SVG, broken data and images over the size cap", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("a", "Read", { file_path: "a.svg" }));
		applyRecord(m, result("a", [{ type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "PHN2Zz4=" } }], 1));
		applyRecord(m, use("b", "Read", { file_path: "b.png" }, 2));
		applyRecord(m, result("b", png('"><script>'), 3));
		applyRecord(m, use("c", "Read", { file_path: "c.png" }, 4));
		applyRecord(m, result("c", png("A".repeat(MAX_IMAGE_CHARS + 4)), 5));
		for (const id of ["a", "b", "c"]) {
			expect(m.tools.get(id)!.image).toBeUndefined();
			expect(m.tools.get(id)!.imageNote).toBeTruthy();
		}
		expect(m.tools.get("c")!.imageNote).toMatch(/too large/);
		expect(m.imageToolIds).toEqual([]);
	});

	it(`keeps image data for the newest ${IMAGES_KEPT} calls only`, () => {
		const m = newSession("s", "f", "d");
		const n = IMAGES_KEPT + 2;
		for (let i = 0; i < n; i++) {
			applyRecord(m, use("t" + i, "mcp__claude-in-chrome__computer", { action: "screenshot" }, i * 2));
			applyRecord(m, result("t" + i, png(), i * 2 + 1));
		}
		expect(m.imageToolIds).toHaveLength(IMAGES_KEPT);
		expect(m.tools.get("t0")!.image).toBeUndefined();
		expect(m.tools.get("t0")!.imageNote).toMatch(/newest/);
		expect(m.tools.get("t" + (n - 1))!.image).toBeDefined();
	});

	it("doesn't count a replayed result twice", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "Read", { file_path: "x.png" }));
		applyRecord(m, result("t1", png(), 1));
		applyRecord(m, result("t1", png(), 1));
		expect(m.imageToolIds).toEqual(["t1"]);
	});
});

describe("web lookups", () => {
	it("keeps WebFetch's status and size", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "WebFetch", { url: "https://example.com", prompt: "Summarize" }));
		applyRecord(m, result("t1", "# Example\nA page.", 1, { bytes: 467975, code: 200, codeText: "OK", result: "# Example", durationMs: 140, url: "https://example.com" }));
		expect(m.tools.get("t1")!.web).toEqual({ code: 200, status: "OK", bytes: 467975 });
	});

	it("keeps WebSearch's links and summary, dropping unsafe and repeated links", () => {
		const extra = {
			query: "obsidian plugins",
			results: [
				{ tool_use_id: "srv1", content: [
					{ title: "Obsidian", url: "https://obsidian.md" },
					{ title: "Again", url: "https://obsidian.md" },
					{ title: "Bad", url: "javascript:alert(1)" },
					{ title: "", url: "https://help.obsidian.md/plugins" },
				] },
				"Obsidian has a plugin directory.\n\n\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.",
			],
		};
		const info = webInfo("WebSearch", extra, "ignored")!;
		expect(info.links).toEqual([
			{ title: "Obsidian", url: "https://obsidian.md/" },
			{ title: "https://help.obsidian.md/plugins", url: "https://help.obsidian.md/plugins" },
		]);
		expect(info.summary).toBe("Obsidian has a plugin directory.");
	});

	it("reads WebSearch's result text when there is no structured result", () => {
		const text = 'Web search results for query: "x"\n\nLinks: [{"title":"A","url":"https://a.example"},{"title":"B","url":"ftp://b.example"}]\n\nThe summary.\n\nREMINDER: You MUST include the sources above in your response.';
		expect(webSearchFromText(text)).toEqual({ links: [{ title: "A", url: "https://a.example/" }], summary: "The summary." });
		// Clipped JSON stays as text instead of being lost.
		expect(webSearchFromText('Links: [{"title":"A","url":"https://a.ex')!.summary).toContain("Links: [");
	});

	it("allows only http and https links", () => {
		expect(safeUrl("https://x.example/a")).toBe("https://x.example/a");
		expect(safeUrl("javascript:alert(1)")).toBeUndefined();
		expect(safeUrl("data:text/html,hi")).toBeUndefined();
		expect(safeUrl("not a url")).toBeUndefined();
		expect(safeUrl(42)).toBeUndefined();
	});
});

describe("shared screen renderers", () => {
	it("recognizes browser tools and names their action", () => {
		expect(isBrowserTool("mcp__claude-in-chrome__navigate")).toBe(true);
		expect(isBrowserTool("mcp__playwright__browser_click")).toBe(true);
		expect(isBrowserTool("mcp__Claude_Browser__read_page")).toBe(true);
		expect(isBrowserTool("mcp__plugin_claude-platform_docs__get_doc")).toBe(false);
		expect(isBrowserTool("Bash")).toBe(false);
		expect(browserAction("mcp__claude-in-chrome__computer", { action: "left_click" })).toBe("computer: left click");
		expect(browserAction("mcp__playwright__browser_take_screenshot", {})).toBe("take screenshot");
		expect(browserAction("mcp__claude-in-chrome__navigate", { url: "https://x" })).toBe("navigate");
	});

	it("picks a renderer by tool, falling back for unknown tools", () => {
		const fallback = rendererFor("SomethingNew");
		expect(rendererFor("WebSearch")).not.toBe(fallback);
		expect(rendererFor("mcp__claude-in-chrome__navigate")).not.toBe(fallback);
		expect(rendererFor("mcp__plugin_x__get_doc")).toBe(fallback);
		expect(rendererFor("Bash")).toBe(rendererFor("PowerShell"));
	});
});

/** Just enough of Obsidian's element helpers to run a renderer outside the app. */
class FakeEl {
	children: FakeEl[] = [];
	text = "";
	cls = "";
	attr: Record<string, unknown> = {};
	constructor(public tag = "div") {}
	createEl(tag: string, o: { cls?: string; text?: string; href?: string; attr?: Record<string, unknown> } = {}) {
		const el = new FakeEl(tag);
		el.cls = o.cls ?? "";
		el.text = o.text ?? "";
		el.attr = { ...(o.attr ?? {}), ...(o.href ? { href: o.href } : {}) };
		this.children.push(el);
		return el;
	}
	createDiv(o = {}) { return this.createEl("div", o); }
	createSpan(o = {}) { return this.createEl("span", o); }
	appendChild(c: FakeEl) { this.children.push(c); return c; }
	setText(t: string) { this.text = t; }
	empty() { this.children = []; }
	toggleClass() {}
	all(): FakeEl[] { return this.children.flatMap((c) => [c, ...c.all()]); }
}
const ctx = (vaultImage?: string) => ({ link: () => new FakeEl("span") as unknown as HTMLElement, vaultImage: () => vaultImage });
const render = (call: Record<string, unknown>, vaultImage?: string) => {
	const el = new FakeEl();
	renderToolBody(el as unknown as HTMLElement, { id: "x", agentId: "main", input: {}, start: 0, end: 1, ...call } as never, ctx(vaultImage));
	return el.all();
};

describe("review follow-ups", () => {
	it("doesn't treat inherited object properties as renderers", () => {
		const fallback = rendererFor("SomethingNew");
		expect(rendererFor("toString")).toBe(fallback);
		expect(rendererFor("__proto__")).toBe(fallback);
		expect(() => render({ name: "__proto__", input: { a: 1 } })).not.toThrow();
	});

	it("reads pytest -q's undecorated totals", () => {
		expect(testSummary("..F.\n1 failed, 3 passed in 0.12s\n")).toMatchObject({ runner: "pytest", passed: 3, failed: 1 });
		expect(testSummary("....\n4 passed in 0.05s\n")).toMatchObject({ runner: "pytest", passed: 4, failed: 0 });
	});

	it("doesn't report a go test -v run as green when a package failed to build", () => {
		const out = "=== RUN   TestA\n--- PASS: TestA (0.00s)\nPASS\nok  \texample.com/a\t0.01s\nFAIL\texample.com/b [build failed]\nFAIL\n";
		const s = testSummary(out)!;
		expect(s.failed).toBeGreaterThan(0);
	});

	it("takes mocha's failures and skips from the latest run only", () => {
		const out = "  2 passing (5ms)\n  1 pending\n  1 failing\n\n  1) broke\n\n  4 passing (6ms)\n";
		expect(testSummary(out)).toMatchObject({ runner: "mocha", passed: 4, failed: 0, skipped: 0 });
	});

	it("evicts the oldest images by time, not by the order transcripts are read", () => {
		const m = newSession("s", "f", "d");
		// Main transcript first: newer screenshots at 100+.
		for (let i = 0; i < IMAGES_KEPT; i++) {
			applyRecord(m, use("main" + i, "mcp__claude-in-chrome__computer", { action: "screenshot" }, 100 + i * 2));
			applyRecord(m, result("main" + i, png(), 101 + i * 2));
		}
		// Then a sub-agent transcript with an older screenshot.
		applyRecord(m, use("sub", "mcp__claude-in-chrome__computer", { action: "screenshot" }, 1), "agent-1");
		applyRecord(m, result("sub", png(), 2), "agent-1");
		for (let i = 0; i < IMAGES_KEPT; i++) expect(m.tools.get("main" + i)!.image).toBeDefined();
		expect(m.tools.get("sub")!.image).toBeUndefined();
	});

	it("changes the screen key when a shown call's image is dropped", () => {
		const call = { id: "x", agentId: "main", name: "Read", input: {}, start: 0, end: 1, image: { mediaType: "image/png", data: "AA==" } };
		const before = callKey(call);
		const after = callKey({ ...call, image: undefined, imageNote: "Only the newest 4 images are kept in memory." });
		expect(after).not.toBe(before);
	});

	it("names built-in browser actions without an MCP prefix", () => {
		expect(browserAction("browser_take_screenshot", {})).toBe("take screenshot");
		expect(browserAction("browser_navigate", { url: "https://x" })).toBe("navigate");
	});

	it("shows a failed image Read's error, and text that came with an image", () => {
		const failed = render({ name: "Read", input: { file_path: "C:\\vault\\a.png" }, isError: true, result: "File is too large" }, "app://local/a.png");
		expect(failed.some((e) => e.tag === "img")).toBe(false);
		expect(failed.some((e) => e.text.includes("File is too large"))).toBe(true);
		const withText = render({ name: "Read", input: { file_path: "C:\\tmp\\b.png" }, result: "[image]\nNote: resized to 800px", image: { mediaType: "image/png", data: "AA==" } });
		expect(withText.some((e) => e.tag === "img")).toBe(true);
		expect(withText.some((e) => e.text.includes("resized to 800px"))).toBe(true);
		const plain = render({ name: "Read", input: { file_path: "C:\\tmp\\c.png" }, result: "[image]", image: { mediaType: "image/png", data: "AA==" } });
		expect(plain.some((e) => e.text.includes("[image]"))).toBe(false);
	});
});

describe("review follow-ups, round 2", () => {
	it("keeps vitest file and jest suite failures when every test passed", () => {
		const v = testSummary(" Test Files  1 failed | 1 passed (2)\n      Tests  2 passed (2)\n")!;
		expect(v).toMatchObject({ runner: "vitest", passed: 2, failed: 0, failedFiles: 1 });
		expect(testSummaryText(v)).toBe("vitest: 1 file failed · 2 passed");
		const j = testSummary("Test Suites: 1 failed, 2 passed, 3 total\nTests:       5 passed, 5 total\n")!;
		expect(j).toMatchObject({ runner: "jest", passed: 5, failed: 0, failedFiles: 1 });
		expect(testSummaryText(j)).toBe("jest: 1 suite failed · 5 passed");
		expect(testSummary(" Test Files  2 passed (2)\n      Tests  4 passed (4)\n")!.failedFiles).toBeFalsy();
	});

	it("counts only the latest cargo run, keeping every test binary in it", () => {
		const run = (failed: number) =>
			`     Running unittests src/lib.rs (target/debug/deps/x-1a2b)\ntest result: ${failed ? "FAILED" : "ok"}. 3 passed; ${failed} failed; 0 ignored; 0 measured\n` +
			"     Running tests/api.rs (target/debug/deps/api-3c4d)\ntest result: ok. 2 passed; 0 failed; 1 ignored; 0 measured\n";
		expect(testSummary(run(1) + run(0))).toMatchObject({ runner: "cargo", passed: 5, failed: 0, skipped: 1 });
	});

	it("counts only the latest go test result per package", () => {
		const quiet = "FAIL\texample.com/a\t0.02s\nok  \texample.com/b\t0.01s\nok  \texample.com/a\t0.01s\n";
		expect(testSummary(quiet)).toMatchObject({ runner: "go test", passed: 2, failed: 0, unit: "packages" });
		const verbose = (s: string) => `=== RUN   TestA\n--- ${s}: TestA (0.00s)\n${s === "PASS" ? "PASS\nok  " : "FAIL\nFAIL"}\texample.com/a\t0.01s\n`;
		expect(testSummary(verbose("FAIL") + verbose("PASS"))).toMatchObject({ passed: 1, failed: 0, unit: "tests" });
	});

	it("counts packages for go test without -v, even when it prints failing tests", () => {
		const out = "--- FAIL: TestB (0.00s)\n    b_test.go:9: wrong\nFAIL\nFAIL\texample.com/b\t0.01s\nok  \texample.com/a\t0.01s\n";
		expect(testSummary(out)).toMatchObject({ runner: "go test", passed: 1, failed: 1, unit: "packages" });
	});

	it("refuses base64 with the wrong length or padding", () => {
		for (const data of ["A", "A==", "AAAAA", "AA=A"]) {
			const m = newSession("s", "f", "d");
			applyRecord(m, use("t1", "Read", { file_path: "x.png" }));
			applyRecord(m, result("t1", png(data), 1));
			expect(m.tools.get("t1")!.image, data).toBeUndefined();
			expect(m.imageToolIds).toEqual([]);
		}
	});
});

describe("questions on the shared screen (#116)", () => {
	const ask = {
		questions: [
			{
				question: "Which colour should the button be?",
				header: "Colour",
				options: [
					{ label: "Teal", description: "Matches the logo" },
					{ label: "Grey", description: "Quieter" },
				],
				multiSelect: false,
			},
		],
	};
	const draw = (call: Record<string, unknown>, answerIn?: string) => {
		const el = new FakeEl();
		renderToolBody(el as unknown as HTMLElement, { id: "q", agentId: "main", name: "AskUserQuestion", input: ask, start: 0, ...call }, { ...ctx(), answerIn });
		return el.all();
	};
	const texts = (els: FakeEl[]) => els.map((e) => e.text);

	it("shows a waiting question as text, with its options and where to answer", () => {
		const els = draw({}, "Claudian");
		expect(texts(els)).toEqual(expect.arrayContaining(["Colour", "Which colour should the button be?", "Teal", "Matches the logo", "Grey", "Quieter", "Waiting for your answer in Claudian."]));
		expect(els.some((e) => e.text.includes('"questions"'))).toBe(false);
		expect(els.some((e) => e.cls.includes("is-chosen"))).toBe(false);
	});

	it("marks the option chosen once answered", () => {
		const els = draw({ end: 5, result: 'User has answered your questions: "Which colour should the button be?"="Grey". You can now continue with the user\'s answers in mind.' });
		const chosen = els.filter((e) => e.cls.includes("is-chosen"));
		expect(chosen).toHaveLength(1);
		expect(chosen[0].all().map((e) => e.text)).toContain("✓ Grey");
		expect(texts(els).some((t) => t.startsWith("Waiting"))).toBe(false);
		// The answer is shown by the option, not repeated as text.
		expect(els.some((e) => e.cls === "cc-result")).toBe(false);
	});

	it("shows an answer of your own that isn't an option", () => {
		const els = draw({ end: 5, result: '"Which colour should the button be?"="Whatever the theme uses, "accent" maybe". Continue.' });
		expect(texts(els)).toContain('Answer: Whatever the theme uses, "accent" maybe');
		expect(els.some((e) => e.cls.includes("is-chosen"))).toBe(false);
	});

	it("marks several options when several can be chosen", () => {
		const input = { questions: [{ question: "Which days?", options: [{ label: "Mon" }, { label: "Tue" }, { label: "Wed" }], multiSelect: true }] };
		const el = new FakeEl();
		renderToolBody(el as unknown as HTMLElement, { id: "q", agentId: "main", name: "AskUserQuestion", input, start: 0, end: 1, result: '"Which days?"="Mon, Wed".' }, ctx());
		const all = el.all();
		expect(all.filter((e) => e.cls.includes("is-chosen")).length).toBe(2);
		expect(texts(all)).toContain("Any number can be chosen.");
	});

	it("reads each answer when there are several questions", () => {
		const qs = questionsOf({ questions: [{ question: "First?", options: [] }, { question: "Second?", options: [] }] })!;
		expect(answersOf('User has answered your questions: "First?"="One", "Second?"="Two". You can now continue.', qs)).toEqual(new Map([[0, "One"], [1, "Two"]]));
		expect(answersOf("The user declined to answer.", qs).size).toBe(0);
	});

	it("shows a reply it can't pair with the questions as it is: Codex's typed answer, or a decline", () => {
		const codex = { questions: [{ question: "Proceed with the migration?", options: ["Yes", "No"] }] };
		const el = new FakeEl();
		renderToolBody(el as unknown as HTMLElement, { id: "q", agentId: "main", name: "AskUserQuestion", input: codex, start: 0, end: 1, result: "yes, go ahead" }, ctx());
		const all = el.all();
		expect(texts(all)).toEqual(expect.arrayContaining(["Proceed with the migration?", "Yes", "No", "yes, go ahead"]));
		const declined = draw({ end: 5, isError: true, result: 'The user doesn\'t want to proceed. "Which colour should the button be?"="Teal"' });
		expect(declined.some((e) => e.cls.includes("is-chosen"))).toBe(false);
		expect(declined.some((e) => e.cls === "cc-result" && e.text.startsWith("The user doesn't want to proceed"))).toBe(true);
	});

	it("falls back to the raw input when it isn't a list of questions", () => {
		for (const input of [{ questions: "Which colour?" }, { questions: [{ options: [] }] }, {}]) {
			const el = new FakeEl();
			renderToolBody(el as unknown as HTMLElement, { id: "q", agentId: "main", name: "AskUserQuestion", input, start: 0 }, ctx());
			expect(el.all().some((e) => e.tag === "pre" && e.cls === "cc-code")).toBe(Object.keys(input).length > 0);
			expect(el.all().some((e) => e.text.startsWith("Waiting"))).toBe(false);
		}
	});

	it("shows a plan sent for approval as text", () => {
		const els = render({ name: "ExitPlanMode", input: { plan: "# Plan\n\n1. Do the thing" }, end: undefined });
		expect(texts(els)).toContain("# Plan\n\n1. Do the thing");
		expect(texts(els)).toContain("Wants you to approve this plan. It is also in the Plan section.");
		expect(els.some((e) => e.text === "running…")).toBe(false);
	});
});
