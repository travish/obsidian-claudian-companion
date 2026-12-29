import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fsp, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isTaskOutputPath, taskOutputTail } from "../src/data/taskOutput";

describe("background output paths (#142)", () => {
	it.each([
		"C:\\Users\\me\\AppData\\Local\\Temp\\claude\\C--vault\\0f9a\\tasks\\b1.output",
		"c:/Temp/claude/tasks/b1.output",
		"/tmp/claude-501/-home-me-vault/0f9a/tasks/b1.output",
	])("accepts a task's own output file: %s", (path) => {
		expect(isTaskOutputPath(path, "b1")).toBe(true);
	});

	it.each([
		["another kind of file", "C:\\Users\\me\\.ssh\\id_rsa", "b1"],
		["another task's output", "/tmp/claude/tasks/b2.output", "b1"],
		["a file outside a tasks folder", "/tmp/claude/b1.output", "b1"],
		["a path that climbs", "/tmp/claude/../../home/me/tasks/b1.output", "b1"],
		["a relative path", "tasks/b1.output", "b1"],
		["a network path", "\\\\server\\share\\tasks\\b1.output", "b1"],
		["a network path with slashes", "//server/share/tasks/b1.output", "b1"],
		["a network path with mixed slashes", "/\\server\\share\\tasks\\b1.output", "b1"],
		["a device path", "\\\\?\\C:\\tmp\\tasks\\b1.output", "b1"],
		["a drive-relative path", "C:tasks\\b1.output", "b1"],
		["a task id that is a path", "/tmp/tasks/x/tasks/b1.output", "x/tasks/b1"],
		["an empty task id", "/tmp/tasks/.output", ""],
	])("refuses %s", (_, path, id) => {
		expect(isTaskOutputPath(path, id)).toBe(false);
	});
});

describe("taskOutputTail", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "cc-output-"));
		mkdirSync(join(root, "tasks"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(root, { recursive: true, force: true });
	});

	it("reads a task's output file", async () => {
		const outputPath = join(root, "tasks", "b1.output");
		writeFileSync(outputPath, "built\n");
		const tail = taskOutputTail({ id: "b1", outputPath });
		await tail.read();
		expect(tail.text).toBe("built");
		expect(tail.error).toBeUndefined();
	});

	it("never touches any other file, and says why", async () => {
		const outputPath = join(root, "secret.txt");
		writeFileSync(outputPath, "secret\n");
		const stat = vi.spyOn(fsp, "stat");
		const open = vi.spyOn(fsp, "open");
		const tail = taskOutputTail({ id: "b1", outputPath });
		expect(await tail.read()).toBe(false);
		expect(await tail.read(true)).toBe(false);
		expect(tail.text).toBe("");
		expect(tail.error).toBe("not a background command's output file");
		expect(tail.attempted).toBe(true);
		expect(stat).not.toHaveBeenCalled();
		expect(open).not.toHaveBeenCalled();
	});
});
