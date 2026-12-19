import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { applyRecord, newSession } from "../src/data/transcript";
import { PlanFile, findPlanFile, isInside, newPlanLookup, planNote, planTitle, planViewKey, refreshPlanFile, safeFileName, uniqueNotePath } from "../src/data/plan";

const ts = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s)).toISOString();
const use = (id: string, name: string, input: Record<string, unknown>, s = 0) => ({
	type: "assistant", timestamp: ts(s), message: { id: "m" + id, content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, content: unknown, s: number, toolUseResult?: unknown, isError = false) => ({
	type: "user", timestamp: ts(s), toolUseResult, message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
});
const attachment = (attachment: Record<string, unknown>, s: number) => ({ type: "attachment", timestamp: ts(s), attachment });
const PLAN_FILE = "C:\\Users\\me\\.claude\\plans\\brave-otter-of-s1.md";

describe("plans in transcripts", () => {
	it("takes the plan from ExitPlanMode's input, and marks it approved from the result", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, use("p1", "ExitPlanMode", { plan: "# Plan: Ship it\n\n- step", planFilePath: PLAN_FILE }, 1));
		expect(m.plan).toEqual({ text: "# Plan: Ship it\n\n- step", path: PLAN_FILE, t: Date.parse(ts(1)) });
		applyRecord(m, result("p1", "User has approved your plan.", 5, { plan: "# Plan: Ship it\n\n- step", isAgent: false, filePath: PLAN_FILE }));
		expect(m.plan).toMatchObject({ approved: true, t: Date.parse(ts(5)) });
	});

	it("reads the plan from the result when the input is empty (newer Claude Code)", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, use("p1", "ExitPlanMode", {}, 1));
		expect(m.plan).toBeUndefined();
		applyRecord(m, result("p1", "approved", 2, { plan: "# New plan", isAgent: false, filePath: PLAN_FILE }));
		expect(m.plan).toMatchObject({ text: "# New plan", path: PLAN_FILE, approved: true });
	});

	it("marks a rejected plan as not approved", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, use("p1", "ExitPlanMode", { plan: "# A" }, 1));
		applyRecord(m, result("p1", "The user doesn't want to proceed with this tool use.", 2, "Error: rejected", true));
		expect(m.plan).toMatchObject({ text: "# A", approved: false });
	});

	it("follows plan-mode attachments and writes to the plan file", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, attachment({ type: "plan_mode", reminderType: "full", isSubAgent: false, planFilePath: PLAN_FILE, planExists: false }, 1));
		expect(m.plan).toEqual({ path: PLAN_FILE, t: Date.parse(ts(1)) });
		applyRecord(m, use("w1", "Write", { file_path: PLAN_FILE, content: "# Draft" }, 2));
		applyRecord(m, result("w1", "ok", 2));
		expect(m.plan!.text).toBe("# Draft");
		applyRecord(m, use("e1", "Edit", { file_path: PLAN_FILE, old_string: "Draft", new_string: "Final" }, 3));
		applyRecord(m, result("e1", "ok", 3));
		expect(m.plan).toMatchObject({ text: "# Final", t: Date.parse(ts(3)) }); // the edit is applied to the known text
		applyRecord(m, attachment({ type: "plan_file_reference", planFilePath: PLAN_FILE, planContent: "# Final" }, 4));
		expect(m.plan!.text).toBe("# Final");
	});

	it("ignores ordinary files, other attachments and sub-agents' plans", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, use("w1", "Write", { file_path: "C:\\vault\\notes\\plan.md", content: "# Not a plan" }, 1));
		applyRecord(m, attachment({ type: "queued_command", prompt: "hi" }, 2));
		applyRecord(m, use("p1", "ExitPlanMode", { plan: "# Sub plan" }, 3), "agent-1");
		expect(m.plan).toBeUndefined();
	});
});

describe("plan notes", () => {
	it("titles a plan by its first heading, without a Plan: prefix", () => {
		expect(planTitle("# Plan: Get AH Hotkeys into the MCM\n\n## Context", "x")).toBe("Get AH Hotkeys into the MCM");
		expect(planTitle("Intro\n\n## Roadmap issues ##\n", "x")).toBe("Roadmap issues");
		expect(planTitle("No heading here", "Session title")).toBe("Session title");
	});

	it("makes a safe file name", () => {
		expect(safeFileName('Fix: a/b\\c *now* "please" [#1]?')).toBe("Fix a b c now please 1");
		expect(safeFileName("...hidden")).toBe("hidden");
		expect(safeFileName("  :/  ")).toBe("Plan");
		expect(safeFileName("x".repeat(200))).toHaveLength(80);
	});

	it("numbers a note name that is taken", () => {
		const taken = new Set(["Claude plans/Ship it.md", "Claude plans/Ship it 2.md"]);
		expect(uniqueNotePath("Claude plans", "Ship it", (p) => taken.has(p))).toBe("Claude plans/Ship it 3.md");
		expect(uniqueNotePath("/Claude plans/", "New", () => false)).toBe("Claude plans/New.md");
		expect(uniqueNotePath("", "Top", () => false)).toBe("Top.md");
	});

	it("writes frontmatter Bases can read, quoting strings safely", () => {
		const note = planNote("\n# Plan: Ship it\n- a", {
			title: 'Ship "it": now', sessionId: "s1", updated: Date.parse(ts(5)), project: "O:\\pkms", approved: true, planFile: PLAN_FILE,
		});
		expect(note).toBe(
			"---\n" +
			'title: "Ship \\"it\\": now"\n' +
			"type: claude-plan\n" +
			'session: "s1"\n' +
			"date: 2026-12-18\n" +
			'updated: "2026-12-18T10:00:05.000Z"\n' +
			'project: "O:\\\\pkms"\n' +
			"approved: true\n" +
			'plan-file: "brave-otter-of-s1.md"\n' +
			"---\n\n" +
			"# Plan: Ship it\n- a\n",
		);
	});
});

describe("plan files", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "occ-plan-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("only reads Markdown files directly in the plans folder", () => {
		expect(isInside(dir, join(dir, "a-of-s1.md"))).toBe(true);
		expect(isInside(dir, join(dir, "sub", "a.md"))).toBe(false);
		expect(isInside(dir, join(dir, "..", "a.md"))).toBe(false);
		expect(isInside(dir, join(dir, "a.txt"))).toBe(false);
		expect(isInside(dir, "C:\\Windows\\win.ini")).toBe(false);
	});

	it("finds the newest plan file named after a session", async () => {
		writeFileSync(join(dir, "old-of-s1.md"), "old");
		writeFileSync(join(dir, "new-of-s1.md"), "new");
		writeFileSync(join(dir, "other-of-s2.md"), "other");
		mkdirSync(join(dir, "dir-of-s1.md"));
		utimesSync(join(dir, "old-of-s1.md"), 1000, 1000);
		utimesSync(join(dir, "new-of-s1.md"), 2000, 2000);
		expect(await findPlanFile(dir, "s1")).toBe(join(dir, "new-of-s1.md"));
		expect(await findPlanFile(dir, "s3")).toBeUndefined();
		expect(await findPlanFile(join(dir, "missing"), "s1")).toBeUndefined();
	});

	it("re-reads a plan file only when it changes", async () => {
		const path = join(dir, "a-of-s1.md");
		writeFileSync(path, "# One");
		utimesSync(path, 1000, 1000);
		const f = new PlanFile(path);
		expect(await f.read()).toBe(true);
		expect(f.text).toBe("# One");
		expect(await f.read()).toBe(false);
		writeFileSync(path, "# Two");
		utimesSync(path, 2000, 2000);
		expect(await f.read()).toBe(true);
		expect(f).toMatchObject({ text: "# Two", version: 2 });
		rmSync(path);
		expect(await f.read()).toBe(true);
		expect(f.text).toBeUndefined();
		expect(f.error).toBeUndefined(); // a missing file is quiet
		mkdirSync(path);
		await f.read();
		expect(f.error).toBe("not a file");
	});
});

describe("choosing the plan file to show", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "occ-planpick-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));
	const SEARCH = 10_000;

	it("falls back to the file named after the session when the named file is missing", async () => {
		writeFileSync(join(dir, "found-of-s1.md"), "# Found");
		const st = newPlanLookup();
		expect(await refreshPlanFile(st, dir, "s1", join(dir, "gone-of-s1.md"), 0, SEARCH)).toBe(true);
		expect(st.file?.path).toBe(join(dir, "found-of-s1.md"));
		expect(await refreshPlanFile(st, dir, "s1", join(dir, "gone-of-s1.md"), 1000, SEARCH)).toBe(false); // nothing changed
	});

	it("prefers the named file once it exists", async () => {
		writeFileSync(join(dir, "found-of-s1.md"), "# Found");
		const st = newPlanLookup();
		await refreshPlanFile(st, dir, "s1", join(dir, "named-of-s1.md"), 0, SEARCH);
		writeFileSync(join(dir, "named-of-s1.md"), "# Named");
		expect(await refreshPlanFile(st, dir, "s1", join(dir, "named-of-s1.md"), 1000, SEARCH)).toBe(true);
		expect(st.file?.text).toBe("# Named");
	});

	it("looks again for a newer file named after the session", async () => {
		writeFileSync(join(dir, "old-of-s1.md"), "# Old");
		utimesSync(join(dir, "old-of-s1.md"), 1000, 1000);
		const st = newPlanLookup();
		await refreshPlanFile(st, dir, "s1", undefined, 0, SEARCH);
		expect(st.file?.text).toBe("# Old");
		writeFileSync(join(dir, "new-of-s1.md"), "# New");
		await refreshPlanFile(st, dir, "s1", undefined, 5000, SEARCH);
		expect(st.file?.text).toBe("# Old"); // not yet: searches are spaced out
		expect(await refreshPlanFile(st, dir, "s1", undefined, 10_000, SEARCH)).toBe(true);
		expect(st.file?.text).toBe("# New");
	});

	it("starts over when the Claude folder changes", async () => {
		writeFileSync(join(dir, "a-of-s1.md"), "# In old folder");
		const other = mkdtempSync(join(tmpdir(), "occ-planpick2-"));
		try {
			const st = newPlanLookup();
			await refreshPlanFile(st, dir, "s1", undefined, 0, SEARCH);
			expect(st.file).toBeDefined();
			expect(await refreshPlanFile(st, other, "s1", join(dir, "a-of-s1.md"), 1000, SEARCH)).toBe(true);
			expect(st.file).toBeUndefined(); // the old folder's file isn't inside the new one
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("redraws when a different file has text of the same length", async () => {
		writeFileSync(join(dir, "a.md"), "# One");
		writeFileSync(join(dir, "b.md"), "# Two");
		const a = new PlanFile(join(dir, "a.md"));
		const b = new PlanFile(join(dir, "b.md"));
		await a.read();
		await b.read();
		expect(a.version).toBe(b.version);
		expect(planViewKey("s1", true, a, undefined, a.text!)).not.toBe(planViewKey("s1", true, b, undefined, b.text!));
	});
});
