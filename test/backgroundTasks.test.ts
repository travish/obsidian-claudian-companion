import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { applyRecord, justEndedTaskCall, newSession, taskNotification } from "../src/data/transcript";
import { OutputTail, cleanOutput, compactRedraws } from "../src/data/taskOutput";
import { MAX_EVENTS } from "../src/data/transcript";

const ts = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s)).toISOString();
const use = (id: string, name: string, input: Record<string, unknown>, s = 0) => ({
	type: "assistant", timestamp: ts(s), message: { id: "m" + id, content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, text: string, s: number, toolUseResult?: Record<string, unknown>) => ({
	type: "user", timestamp: ts(s), toolUseResult, message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] },
});
const notice = (taskId: string, status: string, s: number) => ({
	type: "user", timestamp: ts(s), origin: { kind: "task-notification" },
	message: { content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>x</tool-use-id>\n<status>${status}</status>\n<summary>Background command "Build" ${status}</summary>\n</task-notification>` },
});
const started = (taskId: string, path = "C:\\tmp\\tasks\\" + taskId + ".output") => ({ backgroundTaskId: taskId, backgroundOutputPath: path, stdout: "", stderr: "" });

describe("background tasks in transcripts", () => {
	it("registers a task from the tool result and ends it on the notification", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "Bash", { command: "npm run build", run_in_background: true }, 0));
		applyRecord(m, result("t1", "Command running in background with ID: b1.", 1, started("b1")));
		expect(m.tools.get("t1")!.taskId).toBe("b1");
		expect(m.tasks.get("b1")).toMatchObject({ toolId: "t1", agentId: "main", outputPath: "C:\\tmp\\tasks\\b1.output", start: Date.parse(ts(1)) });
		expect(m.tasks.get("b1")!.end).toBeUndefined();
		applyRecord(m, notice("b1", "completed", 30));
		expect(m.tasks.get("b1")).toMatchObject({ end: Date.parse(ts(30)), status: "completed", summary: 'Background command "Build" completed' });
		expect(m.firstPrompt).toBeUndefined(); // the notification isn't a prompt
	});

	it("ends a task whose notification was queued while the agent was busy", () => {
		const body = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>";
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "Bash", { command: "a", run_in_background: true }, 0));
		applyRecord(m, result("t1", "running", 1, started("b1")));
		applyRecord(m, { type: "queue-operation", operation: "remove", timestamp: ts(5), content: body }); // not an end
		expect(m.tasks.get("b1")!.end).toBeUndefined();
		applyRecord(m, { type: "queue-operation", operation: "enqueue", timestamp: ts(50), content: body });
		applyRecord(m, { type: "attachment", timestamp: ts(60), attachment: { type: "queued_command", prompt: body } });
		expect(m.tasks.get("b1")).toMatchObject({ end: Date.parse(ts(50)), status: "completed" });

		const m2 = newSession("s", "f", "d");
		applyRecord(m2, use("t1", "Bash", { command: "a", run_in_background: true }, 0));
		applyRecord(m2, result("t1", "running", 1, started("b1")));
		applyRecord(m2, { type: "attachment", timestamp: ts(60), attachment: { type: "queued_command", prompt: body } });
		expect(m2.tasks.get("b1")).toMatchObject({ end: Date.parse(ts(60)), status: "completed" });
	});

	it("ends a task stopped with TaskStop", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "Bash", { command: "sleep 999", run_in_background: true }, 0));
		applyRecord(m, result("t1", "running", 1, started("b1")));
		applyRecord(m, use("t2", "TaskStop", { task_id: "b1" }, 5));
		applyRecord(m, result("t2", "stopped", 6, { message: "Successfully stopped task: b1", task_id: "b1", task_type: "local_bash" }));
		expect(m.tasks.get("b1")).toMatchObject({ end: Date.parse(ts(6)), status: "stopped" });
	});

	it("ignores toolUseResult when a record has several tool results", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("t1", "Bash", { command: "a" }, 0));
		applyRecord(m, use("t2", "Bash", { command: "b" }, 0));
		applyRecord(m, {
			type: "user", timestamp: ts(1), toolUseResult: started("b1"),
			message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }, { type: "tool_result", tool_use_id: "t2", content: "y" }] },
		});
		expect(m.tasks.size).toBe(0);
	});

	it("keeps the first end and ignores unknown or replayed records", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, notice("nope", "completed", 1));
		expect(m.tasks.size).toBe(0);
		applyRecord(m, use("t1", "Bash", { command: "a", run_in_background: true }, 0));
		applyRecord(m, result("t1", "running", 1, started("b1")));
		applyRecord(m, result("t1", "running", 1, started("b1", "C:\\other.output")));
		applyRecord(m, notice("b1", "completed", 10));
		applyRecord(m, notice("b1", "failed", 20));
		expect(m.tasks.get("b1")).toMatchObject({ outputPath: "C:\\tmp\\tasks\\b1.output", status: "completed", end: Date.parse(ts(10)) });
	});

	it("parses notifications in string or text-block form", () => {
		const body = "<task-notification><task-id>b9</task-id><status>failed</status></task-notification>";
		expect(taskNotification(body)).toEqual({ id: "b9", status: "failed", summary: undefined });
		expect(taskNotification([{ type: "text", text: body }])).toMatchObject({ id: "b9" });
		expect(taskNotification("just a prompt")).toBeUndefined();
	});
});

describe("OutputTail", () => {
	let dir: string;
	beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "cc-out-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("reads only what was added, keeping the last lines", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "one\ntwo\n");
		const t = new OutputTail(f, 3);
		expect(await t.read()).toBe(true);
		expect(t.text).toBe("one\ntwo");
		expect(await t.read()).toBe(false);
		appendFileSync(f, "three\nfour\n");
		expect(await t.read()).toBe(true);
		expect(t.text).toBe("two\nthree\nfour");
	});

	it("starts near the end of a large file, without a partial first line", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "x".repeat(5000) + "\nlast line\n");
		const t = new OutputTail(f, 200, 100);
		await t.read();
		expect(t.text).toBe("last line");
	});

	it("starts again when the file is truncated", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "old output that is long\n");
		const t = new OutputTail(f);
		await t.read();
		writeFileSync(f, "new\n");
		await t.read();
		expect(t.text).toBe("new");
	});

	it("keeps a UTF-8 character split across two reads", async () => {
		const f = join(dir, "b.output");
		const bytes = Buffer.from("ok ✓\n");
		writeFileSync(f, bytes.subarray(0, 4)); // "ok " + first byte of ✓
		const t = new OutputTail(f);
		await t.read();
		appendFileSync(f, bytes.subarray(4));
		await t.read();
		expect(t.text).toBe("ok ✓");
	});

	it("is quiet about a missing file and reports other errors", async () => {
		const t = new OutputTail(join(dir, "missing.output"));
		expect(await t.read()).toBe(false);
		expect(t.error).toBeUndefined();
		const d = new OutputTail(dir); // a folder can't be read as a file
		expect(await d.read()).toBe(false);
		expect(d.error).toBeDefined();
	});
});

describe("cleanOutput", () => {
	it("drops colour codes and keeps the last redraw of a progress line", () => {
		expect(cleanOutput("\x1b[32m✓ passed\x1b[0m\r\n 10%\r 50%\r100%\ndone")).toBe("✓ passed\n100%\ndone");
		expect(cleanOutput("a\nb\nc\nd", 2)).toBe("c\nd");
	});
});

describe("review follow-ups", () => {
	let dir: string;
	beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "cc-out-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("clears the text when the file is truncated to empty", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "old output\n");
		const t = new OutputTail(f);
		await t.read();
		writeFileSync(f, "");
		expect(await t.read()).toBe(true);
		expect(t.text).toBe("");
	});

	it("doesn't keep overwritten progress redraws in its buffer", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "start\n");
		const t = new OutputTail(f);
		await t.read();
		for (let i = 1; i <= 2000; i++) appendFileSync(f, `\rprogress ${i}/2000`);
		await t.read();
		expect(t.text).toBe("start\nprogress 2000/2000");
		expect((t as unknown as { raw: string }).raw.length).toBeLessThan(100);
	});

	it("compacts redraws but keeps a trailing \\r for the next one", () => {
		expect(compactRedraws("a\r10%\r50%")).toBe("50%");
		expect(compactRedraws("10%\r50%\r")).toBe("50%\r");
		expect(cleanOutput(compactRedraws("x\r") + "\nnext")).toBe("x\nnext"); // "\r\n" split across reads
		expect(compactRedraws("\x1b[32mok\x1b[0m\n")).toBe("\x1b[32mok\x1b[0m\n");
	});

	it("a fresh read runs again after a read in progress", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "a\n");
		const t = new OutputTail(f);
		const spy = vi.spyOn(t as unknown as { readOnce: () => Promise<boolean> }, "readOnce");
		const first = t.read();
		expect(t.read()).toBe(first); // shared
		const fresh = t.read(true);
		await fresh;
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("marks a read as attempted even when the file is missing", async () => {
		const t = new OutputTail(join(dir, "gone.output"));
		expect(t.attempted).toBe(false);
		await t.read();
		expect(t.attempted).toBe(true);
		expect(t.mtimeMs).toBe(0);
	});

	it("keeps a running background command's call past eviction, and drops it once it ends", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("bg", "Bash", { command: "build", run_in_background: true }, 0));
		applyRecord(m, result("bg", "running", 1, started("b1")));
		for (let i = 0; i < MAX_EVENTS + 5; i++) {
			applyRecord(m, use("t" + i, "Read", { file_path: "x" }, 2));
			applyRecord(m, result("t" + i, "ok", 3));
		}
		expect(m.events.some((e) => e.toolId === "bg")).toBe(false);
		expect(m.tools.has("bg")).toBe(true);
		expect(m.tools.has("t0")).toBe(false); // ordinary calls are still evicted
		applyRecord(m, notice("b1", "completed", 10));
		expect(m.tools.has("bg")).toBe(false);
		expect(m.tasks.has("b1")).toBe(false);
	});
});

describe("review follow-ups, round 2", () => {
	let dir: string;
	beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "cc-out-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("skips a large unread backlog instead of reading all of it", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "start\n");
		const t = new OutputTail(f, 1000, 100);
		await t.read();
		appendFileSync(f, "FIRST of the backlog\n" + "filler line\n".repeat(500) + "latest\n");
		await t.read();
		expect(t.text).not.toContain("FIRST");
		expect(t.text.endsWith("latest")).toBe(true);
		expect(t.text.length).toBeLessThan(200);
	});

	it("applies an end seen before its task's start (sub-agent transcripts are read after the parent's)", () => {
		const m = newSession("s", "f", "d");
		// The parent stops the task first...
		applyRecord(m, use("stop", "TaskStop", { task_id: "b1" }, 20));
		applyRecord(m, result("stop", "stopped", 21, { message: "stopped", task_id: "b1" }));
		expect(m.tasks.size).toBe(0);
		// ...then the start comes in (from the sub-agent's transcript).
		applyRecord(m, use("t1", "Bash", { command: "a", run_in_background: true }, 0));
		applyRecord(m, result("t1", "running", 1, started("b1")));
		expect(m.tasks.get("b1")).toMatchObject({ status: "stopped", end: Date.parse(ts(21)) });
		expect(m.pendingTaskEnds.size).toBe(0);
	});

	it("drops a finished background command's task when its call is evicted", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("bg", "Bash", { command: "a", run_in_background: true }, 0));
		applyRecord(m, result("bg", "running", 1, started("b1")));
		applyRecord(m, notice("b1", "completed", 2));
		expect(m.tasks.has("b1")).toBe(true);
		for (let i = 0; i < MAX_EVENTS + 5; i++) {
			applyRecord(m, use("t" + i, "Read", { file_path: "x" }, 3));
			applyRecord(m, result("t" + i, "ok", 4));
		}
		expect(m.tools.has("bg")).toBe(false);
		expect(m.tasks.has("b1")).toBe(false);
	});

	it("keeps a just-ended command on screen until another tool starts", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("bg", "Bash", { command: "a", run_in_background: true }, 0));
		applyRecord(m, result("bg", "running", 1, started("b1")));
		applyRecord(m, use("r1", "Read", { file_path: "x" }, 5)); // started while the command ran
		applyRecord(m, result("r1", "ok", 6));
		expect(justEndedTaskCall(m, "b1")).toBeUndefined(); // still running
		applyRecord(m, notice("b1", "completed", 10));
		expect(justEndedTaskCall(m, "b1")?.id).toBe("bg");
		applyRecord(m, use("r2", "Read", { file_path: "y" }, 12));
		expect(justEndedTaskCall(m, "b1")).toBeUndefined();
	});
});

describe("review follow-ups, round 3", () => {
	let dir: string;
	beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "cc-out-"))));
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("keeps the latest redraw when the window holds only \\r redraws", async () => {
		const f = join(dir, "b.output");
		let bar = "";
		for (let i = 1; i <= 400; i++) bar += `\rdownloading ${i}/400`;
		writeFileSync(f, bar);
		const t = new OutputTail(f, 200, 1000); // far smaller than the redraws
		await t.read();
		expect(t.text).toBe("downloading 400/400");
	});

	it("treats \\r\\n as one boundary when skipping the partial start", async () => {
		const f = join(dir, "b.output");
		writeFileSync(f, "x".repeat(500) + "\r\nnext line\n");
		const t = new OutputTail(f, 200, 20);
		await t.read();
		expect(t.text).toBe("next line");
	});
});
