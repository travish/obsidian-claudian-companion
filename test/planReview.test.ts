import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fsp, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { join, sep } from "path";
import { tmpdir } from "os";
import { applyRecord, newSession } from "../src/data/transcript";
import { PlanFile, findPlanFile, newPlanLookup, occupiedPaths, planNote, refreshPlanFile, safeFileName, uniqueNotePath } from "../src/data/plan";

// Review follow-ups for #42 that use only the original API (they ran against the old code too).
const ts = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s)).toISOString();
const use = (id: string, name: string, input: Record<string, unknown>, s = 0) => ({
	type: "assistant", timestamp: ts(s), message: { id: "m" + id, content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, s: number, toolUseResult?: unknown) => ({
	type: "user", timestamp: ts(s), toolUseResult, message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
});
const attachment = (attachment: Record<string, unknown>, s: number, extra: Record<string, unknown> = {}) => ({ type: "attachment", timestamp: ts(s), attachment, ...extra });
const A = "C:\\Users\\me\\.claude\\plans\\a-of-s1.md";
const B = "C:\\Users\\me\\.claude\\plans\\b-of-s1.md";

describe("plan review follow-ups", () => {
	it("ignores plan news older than what it has (a replayed record)", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, use("p1", "ExitPlanMode", { plan: "# Old", planFilePath: A }, 1));
		applyRecord(m, result("p1", 2, { plan: "# Old", filePath: A }));
		applyRecord(m, use("w1", "Write", { file_path: A, content: "# New draft" }, 10));
		applyRecord(m, result("w1", 10));
		// The transcript is re-read: the old result comes again, the Write is deduplicated.
		applyRecord(m, result("p1", 2, { plan: "# Old", filePath: A }));
		expect(m.plan).toMatchObject({ text: "# New draft", t: Date.parse(ts(10)) });
		expect(m.plan!.approved).toBeUndefined();
	});

	it("forgets the old plan's text and approval when another plan file is named", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, use("p1", "ExitPlanMode", { plan: "# Plan A", planFilePath: A }, 1));
		applyRecord(m, result("p1", 2, { plan: "# Plan A", filePath: A }));
		applyRecord(m, attachment({ type: "plan_mode_exit", planFilePath: B, planExists: false }, 3));
		expect(m.plan).toEqual({ path: B, t: Date.parse(ts(3)) });
		applyRecord(m, attachment({ type: "plan_file_reference", planFilePath: A, planContent: "# Plan A again" }, 4));
		expect(m.plan).toMatchObject({ path: A, text: "# Plan A again" }); // text that comes with the new path is kept
	});

	it("doesn't take a project's own plans folder for the session plan", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, use("w1", "Write", { file_path: "/project/plans/roadmap.md", content: "# Roadmap" }, 1));
		applyRecord(m, result("w1", 1));
		applyRecord(m, use("e1", "Edit", { file_path: "/project/plans/roadmap.md", old_string: "a", new_string: "b" }, 2));
		applyRecord(m, result("e1", 2));
		expect(m.plan).toBeUndefined();
		// A plan file named by Claude itself (even outside a .claude folder) is followed.
		const custom = "/work/claude-config/plans/x-of-s1.md";
		applyRecord(m, attachment({ type: "plan_mode", planFilePath: custom, planExists: false }, 3));
		applyRecord(m, use("w2", "Write", { file_path: custom, content: "# Custom" }, 4));
		applyRecord(m, result("w2", 4));
		expect(m.plan).toMatchObject({ path: custom, text: "# Custom" });
	});

	it("drops the approval when the plan is drafted again", () => {
		const drafts: [string, (m: ReturnType<typeof newSession>) => void][] = [
			["Write", (m) => applyRecord(m, use("w2", "Write", { file_path: A, content: "# Revised" }, 5))],
			["Edit", (m) => applyRecord(m, use("e2", "Edit", { file_path: A, old_string: "a", new_string: "b" }, 5))],
			["re-entry", (m) => applyRecord(m, attachment({ type: "plan_mode_reentry", planFilePath: A }, 5))],
			["resubmission", (m) => applyRecord(m, use("p2", "ExitPlanMode", { plan: "# Revised", planFilePath: A }, 5))],
		];
		for (const [label, draft] of drafts) {
			const m = newSession("s1", "f", "d");
			applyRecord(m, use("p1", "ExitPlanMode", { plan: "# A", planFilePath: A }, 1));
			applyRecord(m, result("p1", 2, { plan: "# A", filePath: A }));
			expect(m.plan!.approved, label).toBe(true);
			draft(m);
			expect(m.plan!.approved, label).toBeUndefined();
		}
	});

	it("names the plan file without its folder, whatever the system's separator", () => {
		const note = planNote("# P", { title: "P", sessionId: "s1", updated: 0, planFile: A });
		expect(note).toContain('plan-file: "a-of-s1.md"');
		expect(planNote("# P", { title: "P", sessionId: "s1", updated: 0, planFile: "/home/me/.claude/plans/b.md" })).toContain('plan-file: "b.md"');
	});

	it("ignores sub-agent and sidechain plan attachments in the main transcript", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, attachment({ type: "plan_file_reference", planFilePath: A, planContent: "# Main" }, 1));
		applyRecord(m, attachment({ type: "plan_mode", isSubAgent: true, planFilePath: B }, 2));
		applyRecord(m, attachment({ type: "plan_file_reference", planFilePath: B, planContent: "# Side" }, 3, { isSidechain: true }));
		expect(m.plan).toMatchObject({ path: A, text: "# Main" });
	});
});

describe("plan files and links", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "occ-planlink-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("won't read a plan file that is a link", async () => {
		const path = join(dir, "a-of-s1.md");
		writeFileSync(path, "# secret elsewhere");
		const real = fsp.lstat.bind(fsp);
		vi.spyOn(fsp, "lstat").mockImplementation(async (p, o) => {
			const st = await real(p as string, o as never);
			if (String(p) === path) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { isSymbolicLink: () => true, isFile: () => false });
			return st;
		});
		const f = new PlanFile(path);
		await f.read();
		expect(f.text).toBeUndefined();
		expect(f.error).toMatch(/link/);
		expect(await findPlanFile(dir, "s1")).toBeUndefined();
	});

	it("won't follow a real symlink (where the system allows making one)", async () => {
		const outside = join(dir, "..", `occ-outside-${Date.now()}.txt`);
		writeFileSync(outside, "secret");
		const link = join(dir, "l-of-s1.md");
		try {
			symlinkSync(outside, link, "file");
		} catch {
			rmSync(outside, { force: true });
			return; // Windows without Developer Mode can't create symlinks
		}
		try {
			const f = new PlanFile(link);
			await f.read();
			expect(f.text).toBeUndefined();
			expect(await findPlanFile(dir, "s1")).toBeUndefined();
		} finally {
			rmSync(outside, { force: true });
		}
	});
});

describe("plan review follow-ups, round 2", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "occ-planr2-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads the cleaned-up path it checked, not the transcript's spelling", async () => {
		writeFileSync(join(dir, "a-of-s1.md"), "# A");
		const st = newPlanLookup();
		// Spelled by hand: join() would already remove the "..".
		const raw = [dir, "sub", "..", "a-of-s1.md"].join(sep);
		await refreshPlanFile(st, dir, "s1", raw, 0, 10_000);
		expect(st.file?.path).toBe(join(dir, "a-of-s1.md"));
	});

	it("tells apart paths that differ only in case where the system does", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { value: "linux" });
		try {
			const m = newSession("s1", "f", "d");
			applyRecord(m, use("p1", "ExitPlanMode", { plan: "# Upper", planFilePath: "/home/me/.claude/plans/A.md" }, 1));
			applyRecord(m, attachment({ type: "plan_mode_exit", planFilePath: "/home/me/.claude/plans/a.md" }, 2));
			expect(m.plan).toEqual({ path: "/home/me/.claude/plans/a.md", t: Date.parse(ts(2)) });
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("keeps Windows' reserved device names out of note names", () => {
		for (const name of ["AUX", "con", "Nul.md", "COM1", "lpt9", "PRN. ", "trailing dots..."]) {
			const safe = safeFileName(name);
			expect(safe, name).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i);
			expect(safe, name).not.toMatch(/[. ]$/);
		}
		expect(safeFileName("AUX")).toBe("Plan AUX");
		expect(safeFileName("Auxiliary plan")).toBe("Auxiliary plan");
	});

	it("keeps code out of note names (recaps and plans): no backticks, no leading query sign", () => {
		expect(safeFileName("$=dv.paragraph(42)", 80, "Recap")).toBe("dv.paragraph(42)");
		expect(safeFileName("= this.file.name", 80, "Recap")).toBe("this.file.name");
		expect(safeFileName("`$=dv.paragraph(42)`")).toBe("dv.paragraph(42)");
		expect(safeFileName("  $= $=x")).toBe("x");
		expect(safeFileName("..=x")).toBe("x");
		expect(safeFileName("Fix `ls` output")).toBe("Fix ls output");
		// Only a leading sign is a query; one later in the name is plain text.
		expect(safeFileName("a = b")).toBe("a = b");
		expect(safeFileName("Cost $= 5")).toBe("Cost $= 5");
		expect(safeFileName("$=", 80, "Recap")).toBe("Recap");
		// Invisible characters don't hide a sign, and aren't kept.
		expect(safeFileName("\u200b$=x\u200d")).toBe("x");
		expect(safeFileName("a\ufeffb")).toBe("ab");
		for (const name of ["`=x`", "$=$=y", "=`=z`", "\u200b=x"]) {
			const safe = safeFileName(name);
			expect(safe, name).not.toContain("`");
			expect(safe, name).not.toMatch(/^\$?=/);
		}
	});

	it("notices a rewrite with the same text (a new modified time)", async () => {
		const path = join(dir, "a-of-s1.md");
		writeFileSync(path, "# Same");
		utimesSync(path, 1000, 1000);
		const f = new PlanFile(path);
		await f.read();
		const v = f.version;
		utimesSync(path, 2000, 2000);
		expect(await f.read()).toBe(true);
		expect(f.version).toBeGreaterThan(v);
		expect(f.mtimeMs).toBe(2_000_000);
	});

	it("counts folders as taken names", () => {
		const taken = occupiedPaths({ files: ["Claude plans/Other.md"], folders: ["Claude plans/Title.md"] });
		expect(uniqueNotePath("Claude plans", "Title", (p) => taken.has(p.toLowerCase()))).toBe("Claude plans/Title 2.md");
	});
});
