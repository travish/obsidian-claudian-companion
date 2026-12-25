import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fsp, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import * as zlib from "zlib";

import { CodexThreadReader, CodexTooLarge, CodexTranslator, FULL_SCAN_MS, RolloutIndex, forkStart, inVaultFolder, listRollouts, parseHead, readLines, readZstText, streamZstLines, typedText } from "../src/data/codex";
import { ReplayTooLarge, loadCodexSource } from "../src/data/replay";
import { agentName } from "../src/ui/Notifier";
import { boardTitle } from "../src/ui/StatusBar";
import { INITIAL_TAIL_BYTES, applyRecord, newSession } from "../src/data/transcript";
import { classify } from "../src/data/state";
import { contextUsage } from "../src/data/models";
import { SessionStore } from "../src/data/store";
import { ReplayPlayer, buildTimeline, loadSessionSource } from "../src/data/replay";
import { collectRecap } from "../src/recap/buildRecap";
import { SessionModel } from "../src/data/types";

const T0 = Date.parse("2026-12-19T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const ev = (s: number, payload: Record<string, unknown>) => ({ timestamp: at(s), type: "event_msg", payload });
const item = (s: number, it: Record<string, unknown>) => ev(s, { type: "item_completed", item: it });
const raw = (s: number, payload: Record<string, unknown>) => ({ timestamp: at(s), type: "response_item", payload });
const meta = (cwd: string, extra: Record<string, unknown> = {}) => ({ timestamp: at(0), type: "session_meta", payload: { id: "x", cwd, timestamp: at(0), ...extra } });

function model(records: Record<string, unknown>[], cwd = "C:\\vault"): SessionModel {
	const m = newSession("s", "f", "d");
	m.provider = "codex";
	const tr = new CodexTranslator(cwd);
	for (const r of records) for (const c of tr.translate(r)) applyRecord(m, c);
	return m;
}

/** A thread in the current format: a prompt, a command, an edit, an answer. */
const current = [
	{ timestamp: at(0), type: "turn_context", payload: { model: "gpt-5-codex" } },
	ev(0, { type: "task_started" }),
	item(1, { type: "UserMessage", id: "u1", content: [{ type: "text", text: "# Files mentioned by the user:\n- a.md\n## My request for Codex:\nTidy the notes" }] }),
	item(5, { type: "CommandExecution", id: "c1", command: ["bash", "-lc", "ls notes"], aggregated_output: "a.md\nb.md\n", exit_code: 0, status: "completed" }),
	item(9, { type: "CommandExecution", id: "c2", command: "cat missing.md", aggregated_output: "No such file", exit_code: 1, status: "failed" }),
	item(12, { type: "FileChange", id: "f1", status: "completed", changes: { "notes/a.md": { type: "update", unified_diff: "@@ -1 +1 @@\n-old line\n+new line\n" }, "notes/c.md": { type: "add", content: "hello\n" } } }),
	ev(13, { type: "token_count", info: { last_token_usage: { input_tokens: 50_000, cached_input_tokens: 20_000, output_tokens: 800 }, total_token_usage: { total_tokens: 50_800 }, model_context_window: 272_000 } }),
	item(14, { type: "AgentMessage", id: "a1", phase: "final_answer", content: [{ type: "text", text: "Done: tidied a.md and added c.md." }] }),
	// The raw records of the same work, also written: ignored once items are seen.
	raw(14, { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ command: ["ls"] }) }),
	ev(15, { type: "task_complete" }),
];

describe("Codex: translating a thread", () => {
	it("reads the current format into prompts, tool calls with results, model and context", () => {
		const m = model(current);
		expect(m.firstPrompt).toBe("Tidy the notes");
		expect(m.model).toBe("gpt-5-codex");
		const calls = [...m.tools.values()];
		expect(calls.map((c) => [c.name, c.isError])).toEqual([
			["Bash", false],
			["Bash", true],
			["Edit", false],
			["Write", false],
		]);
		expect(calls[0].input).toEqual({ command: "ls notes" });
		expect(calls[0].start).toBe(T0 + 5000);
		// Relative paths are resolved against the thread's folder, so the call can open them.
		expect(calls[2].input).toMatchObject({ file_path: "C:\\vault\\notes\\a.md", old_string: "old line", new_string: "new line" });
		expect(calls[3].input).toMatchObject({ file_path: "C:\\vault\\notes\\c.md", content: "hello\n" });
		expect(m.lastSay).toBe("Done: tidied a.md and added c.md.");
		const lead = m.agents.get("main")!;
		expect(lead.contextTokens).toBe(50_000);
		expect(lead.outputTokens).toBe(800);
		expect(contextUsage(lead.contextTokens, lead.model, undefined, lead.contextWindow)?.window).toBe(272_000);
		expect(m.cwd).toBe("C:\\vault");
		expect(m.agents.get("main")!.turnOpen).toBe(false);
		expect(classify(m, T0 + 30_000)).toBe("waiting");
	});

	it("counts a session as working while a turn is open, even through a long silent command", () => {
		const m = model(current.slice(0, 5));
		expect(m.agents.get("main")!.turnOpen).toBe(true);
		// Codex writes a command only once it's done: two minutes in, nothing new, still its turn.
		expect(classify(m, T0 + 120_000)).toBe("working");
		for (const r of new CodexTranslator().translate(ev(130, { type: "turn_aborted" }))) applyRecord(m, r);
		expect(m.agents.get("main")!.turnOpen).toBe(false);
		expect(classify(m, T0 + 140_000)).not.toBe("working");
	});

	it("reads the earlier format: messages as events, raw calls and their outputs", () => {
		const m = model([
			ev(0, { type: "user_message", message: "<send_user_message_question_reply>Fix the link</send_user_message_question_reply>" }),
			raw(2, { type: "function_call", call_id: "k1", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "grep -r x"] }) }),
			raw(3, { type: "function_call_output", call_id: "k1", output: JSON.stringify({ output: "nothing", metadata: { exit_code: 1 } }) }),
			raw(4, { type: "custom_tool_call", call_id: "k2", name: "apply_patch", input: "*** Begin Patch\n*** Update File: a.md\n@@\n-[[old]]\n+[[new]]\n*** Add File: b.md\n+fresh\n*** End Patch" }),
			raw(5, { type: "custom_tool_call_output", call_id: "k2", output: "Done!" }),
			raw(6, { type: "function_call", call_id: "k3", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "Find it", status: "completed" }, { step: "Fix it", status: "in_progress" }] }) }),
			raw(6, { type: "function_call_output", call_id: "k3", output: "Plan updated" }),
			ev(8, { type: "agent_message", message: "Fixed it." }),
		]);
		expect(m.firstPrompt).toBe("Fix the link");
		const calls = [...m.tools.values()];
		expect(calls.map((c) => [c.name, c.end !== undefined, c.isError])).toEqual([
			["Bash", true, true],
			["Edit", true, false],
			["Write", true, false],
			["TodoWrite", true, false],
		]);
		expect(calls[0].input).toEqual({ command: "grep -r x" });
		expect(calls[1].input).toMatchObject({ file_path: "C:\\vault\\a.md", old_string: "[[old]]", new_string: "[[new]]" });
		expect(calls[2].input).toMatchObject({ file_path: "C:\\vault\\b.md", content: "fresh" });
		expect(calls[3].input).toEqual({ todos: [{ content: "Find it", status: "completed" }, { content: "Fix it", status: "in_progress" }] });
		expect(m.lastSay).toBe("Fixed it.");
	});

	it("shows a question Codex asks as an AskUserQuestion call that needs you", () => {
		const m = model([
			ev(0, { type: "task_started" }),
			raw(1, { type: "function_call", call_id: "q1", name: "request_user_input", arguments: JSON.stringify({ questions: [{ question: "Which folder?", options: ["a", "b"] }] }) }),
		]);
		expect([...m.tools.values()].map((c) => c.name)).toEqual(["AskUserQuestion"]);
		expect(classify(m, T0 + 5000)).toBe("needs-you");
	});

	it("does not repeat token counts written again when only the rate limits moved", () => {
		const usage = { type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 5 }, total_token_usage: { total_tokens: 15 } } };
		const m = model([ev(1, usage), ev(2, usage)]);
		expect(m.agents.get("main")!.outputTokens).toBe(5);
	});

	it("shows a command run through PowerShell (Codex on Windows) as the script, in a PowerShell call", () => {
		const pwsh = "C:\\Users\\me\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\native\\powershell\\pwsh.exe";
		const m = model([
			item(1, { type: "CommandExecution", id: "p1", command: [pwsh, "-Command", "Get-ChildItem -Force"], aggregated_output: "x", exit_code: 0, status: "completed" }),
			item(2, { type: "CommandExecution", id: "p2", command: ["powershell.exe", "-NoProfile", "-Command", "Get-Content a.md"], aggregated_output: "y", exit_code: 0, status: "completed" }),
			item(3, { type: "CommandExecution", id: "p3", command: ["/bin/zsh", "-lc", "ls -la"], aggregated_output: "z", exit_code: 0, status: "completed" }),
			item(4, { type: "CommandExecution", id: "p4", command: ["cmd.exe", "/c", "dir"], aggregated_output: "w", exit_code: 0, status: "completed" }),
		]);
		expect([...m.tools.values()].map((c) => [c.name, c.input.command])).toEqual([
			["PowerShell", "Get-ChildItem -Force"],
			["PowerShell", "Get-Content a.md"],
			["Bash", "ls -la"],
			["Bash", "dir"],
		]);
	});

	it("keeps diff lines that look like file headers once a hunk has started", () => {
		const unified = model([
			item(1, {
				type: "FileChange", id: "d1", status: "completed",
				changes: { "/v/q.sql": { type: "update", unified_diff: "--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n--- old comment\n-select 1;\n+++ banner\n+select 2;\n" } },
			}),
		]);
		expect(unified.tools.get("d1")!.input).toMatchObject({ old_string: "-- old comment\nselect 1;", new_string: "++ banner\nselect 2;" });
		// An apply_patch body (the earlier format) has no file headers at all.
		const patch = model([
			raw(2, { type: "custom_tool_call", call_id: "d2", name: "apply_patch", input: "*** Begin Patch\n*** Update File: /v/r.sql\n--- gone\n+++ added\n*** End of File\n*** End Patch" }),
			raw(3, { type: "custom_tool_call_output", call_id: "d2", output: "Done!" }),
		]);
		expect(patch.tools.get("d2")!.input).toMatchObject({ old_string: "-- gone", new_string: "++ added" });
	});

	it("shows only a shell's script, and other programs' commands whole", () => {
		const m = model([
			item(1, { type: "CommandExecution", id: "g1", command: ["git", "-c", "core.quotepath=false", "status"], aggregated_output: "", exit_code: 0, status: "completed" }),
			item(2, { type: "CommandExecution", id: "g2", command: ["python", "-c", "print(1)"], aggregated_output: "1", exit_code: 0, status: "completed" }),
		]);
		expect([...m.tools.values()].map((c) => c.input.command)).toEqual(["git -c core.quotepath=false status", "python -c print(1)"]);
	});

	it("closes a question left open when its turn is interrupted", () => {
		const m = model([
			ev(0, { type: "task_started" }),
			raw(1, { type: "function_call", call_id: "q1", name: "request_user_input", arguments: JSON.stringify({ questions: [{ question: "Which?" }] }) }),
			ev(5, { type: "turn_aborted" }),
			ev(10, { type: "task_started" }),
			item(11, { type: "UserMessage", id: "u2", content: [{ type: "text", text: "Never mind, do this" }] }),
		]);
		const q = m.tools.get("q1")!;
		expect(q.end).toBeDefined();
		expect(q.isError).toBe(true);
		expect(classify(m, T0 + 12_000)).not.toBe("needs-you");
	});

	it("closes a question answered by what the person types next", () => {
		const m = model([
			ev(0, { type: "task_started" }),
			item(1, { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Pick a folder" }] }),
			raw(2, { type: "function_call", call_id: "q1", name: "request_user_input", arguments: JSON.stringify({ questions: [{ question: "Which?" }] }) }),
			item(9, { type: "UserMessage", id: "u2", content: [{ type: "text", text: "<send_user_message_question_reply>the second</send_user_message_question_reply>" }] }),
		]);
		const q = m.tools.get("q1")!;
		expect(q.end).toBe(T0 + 9000);
		expect(q.isError).toBe(false);
		expect(classify(m, T0 + 10_000)).not.toBe("needs-you");
	});

	it("keeps plans in the current format, where no item reports them", () => {
		const m = model([
			item(1, { type: "UserMessage", id: "u1", content: [{ type: "text", text: "Plan it" }] }),
			raw(2, { type: "function_call", call_id: "p1", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "One", status: "in_progress" }] }) }),
			raw(2, { type: "function_call_output", call_id: "p1", output: "Plan updated" }),
		]);
		const plan = m.tools.get("p1")!;
		expect(plan.name).toBe("TodoWrite");
		expect(plan.input).toEqual({ todos: [{ content: "One", status: "in_progress" }] });
		expect(plan.end).toBeDefined();
	});

	it("counts the session as working while a sub-agent's turn is open after the lead's ended", () => {
		const m = model([ev(0, { type: "task_started" }), ev(5, { type: "task_complete" })]);
		m.agents.set("codex-x", { ...m.agents.get("main")!, id: "codex-x", isMain: false, name: "w", turnOpen: false });
		const tr = new CodexTranslator("/v");
		for (const r of tr.translate(ev(6, { type: "task_started" }))) applyRecord(m, r, "codex-x");
		expect(m.agents.get("codex-x")!.turnOpen).toBe(true);
		expect(classify(m, T0 + 120_000)).toBe("working");
	});

	it("carries the model and the latest usage over from priming, and still counts a repeat once", () => {
		const usage = ev(1, { type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 5 }, total_token_usage: { total_tokens: 15 }, model_context_window: 1000 } });
		const tr = new CodexTranslator("/v");
		const m = newSession("s", "f", "d");
		for (const r of tr.prime([{ timestamp: at(0), type: "turn_context", payload: { model: "gpt-6-luna" } }, ev(0, { type: "task_started" }), usage])) applyRecord(m, r);
		const lead = m.agents.get("main")!;
		expect([m.model, lead.contextWindow, lead.contextTokens, lead.outputTokens, lead.turnOpen]).toEqual(["gpt-6-luna", 1000, 10, 5, true]);
		// The same count again in the tail (only the rate limits moved): not counted twice.
		for (const r of tr.translate({ ...usage, timestamp: at(2) })) applyRecord(m, r);
		expect(lead.outputTokens).toBe(5);
	});

	it("shows the model as soon as a turn's context names it", () => {
		const m = model([{ timestamp: at(0), type: "turn_context", payload: { model: "gpt-6-luna" } }, ev(0, { type: "task_started" })]);
		expect(m.model).toBe("gpt-6-luna");
		expect(m.agents.get("main")!.model).toBe("gpt-6-luna");
		expect(m.lastRole).toBeUndefined();
	});

	it("reports a renamed file at its destination", () => {
		const m = model([
			raw(1, { type: "custom_tool_call", call_id: "mv", name: "apply_patch", input: "*** Begin Patch\n*** Update File: old.md\n*** Move to: new.md\n@@\n-a\n+b\n*** End Patch" }),
			raw(2, { type: "custom_tool_call_output", call_id: "mv", output: "Done!" }),
		]);
		expect(m.tools.get("mv")!.input).toMatchObject({ file_path: "C:\\vault\\new.md", old_string: "a", new_string: "b" });
	});

	it("keeps images that MCP tools return", () => {
		const m = model([
			item(1, { type: "McpToolCall", id: "s1", server: "browser", tool: "screenshot", arguments: {}, status: "completed", result: { content: [{ type: "text", text: "shot" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } }),
		]);
		const c = m.tools.get("s1")!;
		expect(c.result).toContain("shot");
		expect(c.image).toEqual({ mediaType: "image/png", data: "iVBORw0KGgo=" });
	});

	it("shows the image an ImageView item looked at, from its view_image call's output", () => {
		const img = [{ type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" }];
		// The order seen in real sessions: raw call, item, raw output.
		const m = model([
			item(0, { type: "UserMessage", id: "u", content: "look" }),
			raw(1, { type: "function_call", call_id: "v1", name: "view_image", arguments: JSON.stringify({ path: "C:\\vault\\pic.png" }) }),
			item(2, { type: "ImageView", id: "iv1", path: "C:\\vault\\pic.png" }),
			raw(3, { type: "function_call_output", call_id: "v1", output: img }),
		]);
		expect(m.tools.get("iv1")).toMatchObject({ name: "Read", input: { file_path: "C:\\vault\\pic.png" }, image: { mediaType: "image/png", data: "iVBORw0KGgo=" } });
		expect(m.tools.get("iv1")!.end).toBe(T0 + 3000);
		// The output first, then the item.
		const n = model([
			item(0, { type: "UserMessage", id: "u", content: "look" }),
			raw(1, { type: "function_call", call_id: "v2", name: "view_image", arguments: JSON.stringify({ path: "pic.png" }) }),
			raw(2, { type: "function_call_output", call_id: "v2", output: img }),
			item(3, { type: "ImageView", id: "iv2", path: "C:\\vault\\pic.png" }),
		]);
		expect(n.tools.get("iv2")!.image).toEqual({ mediaType: "image/png", data: "iVBORw0KGgo=" });
	});

	it("does not ask again for a question already answered when the next turn is interrupted", () => {
		const m = model([
			ev(0, { type: "task_started" }),
			item(1, { type: "AgentMessage", id: "a1", phase: "final_answer", content: [{ type: "text", text: "Shall I tidy them?" }] }),
			ev(2, { type: "task_complete" }),
			ev(5, { type: "task_started" }),
			item(5, { type: "UserMessage", id: "u2", content: [{ type: "text", text: "Yes please" }] }),
			ev(7, { type: "turn_aborted" }),
		]);
		expect(classify(m, T0 + 10_000)).not.toBe("needs-you");
		// While unanswered, it does ask.
		expect(classify(model([item(1, { type: "AgentMessage", id: "a1", phase: "final_answer", content: [{ type: "text", text: "Shall I?" }] }), ev(2, { type: "task_complete" })]), T0 + 10_000)).toBe("needs-you");
	});

	it("leaves out what Codex wraps around a typed prompt", () => {
		expect(typedText("# Files mentioned by the user:\n- x.md\n## My request for Codex:\nDo it")).toBe("Do it");
		expect(typedText("<send_user_message_question_reply>yes</send_user_message_question_reply>")).toBe("yes");
		expect(typedText("plain")).toBe("plain");
	});
});

describe("Codex: threads and folders", () => {
	it("reads a sub-agent thread's head: parent, role, task and start", () => {
		const head = parseHead(
			JSON.stringify(
				meta("/v", {
					timestamp: at(30),
					source: { subagent: { thread_spawn: { parent_thread_id: "AAAA", agent_nickname: "Ada", agent_role: "explorer", agent_path: "root/find-links" } } },
				}),
			),
		);
		expect(head).toEqual({ cwd: "/v", child: true, parentId: "aaaa", started: T0 + 30_000, born: T0 + 30_000, nickname: "Ada", role: "explorer", task: "find-links" });
		expect(parseHead(JSON.stringify(meta("/v")))).toEqual({ cwd: "/v", child: false, started: T0 });
		expect(parseHead("{ not json")).toBeUndefined();
	});

	it("matches the vault folder and folders inside it, ignoring case only for Windows paths", () => {
		expect(inVaultFolder("c:/Vault/sub", "C:\\vault")).toBe(true);
		expect(inVaultFolder("C:\\vault", "C:\\vault\\")).toBe(true);
		expect(inVaultFolder("C:\\vault2", "C:\\vault")).toBe(false);
		expect(inVaultFolder("/home/me/Vault", "/home/me/vault")).toBe(false);
		expect(inVaultFolder(undefined, "/v")).toBe(false);
		// UNC shares, written with backslashes, are Windows paths too.
		expect(inVaultFolder("\\\\SERVER\\share\\vault\\notes", "\\\\server\\share\\Vault")).toBe(true);
		expect(inVaultFolder("\\\\server\\share\\vault2", "\\\\server\\share\\vault")).toBe(false);
	});
});

describe("Codex: sessions in the store", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "cc-codex-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const ID = (n: number) => `0199aaaa-0000-7000-8000-00000000000${n}`;
	/** Today's folder (threads are filed by the day they start). */
	const dayDir = (home: string, d = new Date()) => join(home, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
	const jsonl = (recs: unknown[]) => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

	function codexHome() {
		const home = join(root, "codex");
		const day = dayDir(home);
		mkdirSync(day, { recursive: true });
		const vault = join(root, "vault");
		// In the vault, with a sub-agent; one elsewhere; a compressed one in the vault.
		writeFileSync(join(day, `rollout-2026-12-19T10-00-00-${ID(1)}.jsonl`), jsonl([meta(vault), ...current]));
		writeFileSync(
			join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`),
			jsonl([
				meta(vault, { timestamp: at(3), source: { subagent: { thread_spawn: { parent_thread_id: ID(1), agent_role: "explorer", agent_path: "root/list-notes" } } } }),
				// History from the parent, copied into the fork: before the sub-agent started.
				item(1, { type: "UserMessage", id: "old", content: [{ type: "text", text: "Tidy the notes" }] }),
				item(4, { type: "CommandExecution", id: "s1", command: "ls", aggregated_output: "a.md", exit_code: 0, status: "completed" }),
				ev(6, { type: "task_complete" }),
			]),
		);
		writeFileSync(join(day, `rollout-2026-12-19T10-02-00-${ID(3)}.jsonl`), jsonl([meta(join(root, "elsewhere")), item(1, { type: "UserMessage", id: "u", content: "other" })]));
		writeFileSync(
			join(day, `rollout-2026-12-19T10-03-00-${ID(4)}.jsonl.zst`),
			zlib.zstdCompressSync(Buffer.from(jsonl([meta(vault), item(2, { type: "UserMessage", id: "z", content: [{ type: "text", text: "From the archive" }] })]))),
		);
		writeFileSync(join(home, "session_index.jsonl"), jsonl([{ id: ID(1), thread_name: "Old name" }, { id: ID(1), thread_name: "Tidy notes" }]));
		const now = new Date();
		for (const n of [1, 2, 3]) utimesSync(join(day, `rollout-2026-12-19T10-0${n - 1}-00-${ID(n)}.jsonl`), now, now);
		utimesSync(join(day, `rollout-2026-12-19T10-03-00-${ID(4)}.jsonl.zst`), now, now);
		return { home, vault, day };
	}

	const store = (home: string, vault: string, codex = true) =>
		new SessionStore({
			claudeDir: join(root, "claude"), vaultPath: vault, allProjects: false, pollMs: 1000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
			limits: { messageChars: 2000, resultChars: 6000 }, codex, codexHome: home,
		});

	it("lists the vault's Codex sessions, with their names and sub-agents, and none from elsewhere", async () => {
		const { home, vault } = codexHome();
		const s = store(home, vault);
		await s.poll();
		expect(s.lastError).toBeUndefined();
		const views = s.sessions();
		expect(views.map((v) => v.model.id).sort()).toEqual([ID(1), ID(4)]);
		const main = s.get(ID(1))!.model;
		expect(main.provider).toBe("codex");
		expect(main.title).toBe("Tidy notes");
		const sub = main.agents.get(`codex-${ID(2)}`)!;
		expect(sub).toMatchObject({ name: "list-notes", type: "explorer", parentId: "main", finished: true });
		// Only its own work: the parent's history copied in before it started is left out.
		expect([...main.tools.values()].filter((c) => c.agentId === sub.id).map((c) => c.input.command)).toEqual(["ls"]);
		expect(s.get(ID(4))!.model.firstPrompt).toBe("From the archive");
	});

	it("keeps going when an archive is corrupt: that thread is skipped, other sessions still load", async () => {
		const { home, vault, day } = codexHome();
		writeFileSync(join(day, `rollout-2026-12-19T11-00-00-${ID(5)}.jsonl.zst`), Buffer.from("not zstd at all"));
		// A cut-off archive: its first line decodes, the rest doesn't.
		const big = jsonl([meta(vault), ...Array.from({ length: 4000 }, (_, i) => item(1, { type: "AgentMessage", id: `m${i}`, content: [{ type: "text", text: `line ${i} ${"x".repeat(i % 97)}` }] }))]);
		const whole = zlib.zstdCompressSync(Buffer.from(big));
		writeFileSync(join(day, `rollout-2026-12-19T11-01-00-${ID(6)}.jsonl.zst`), whole.subarray(0, Math.floor(whole.length / 2)));
		const s = store(home, vault);
		await s.poll();
		expect(s.lastError).toBeUndefined();
		expect(s.get(ID(1))?.model.title).toBe("Tidy notes");
		expect(s.get(ID(5))).toBeUndefined();
	});

	it("includes a session's older sub-agent threads, however long ago they went quiet", async () => {
		const { home, vault, day } = codexHome();
		// The session started three days ago and is active now; its sub-agent went quiet two days ago.
		const started = new Date(Date.now() - 3 * 86_400_000).toISOString();
		const parent = join(day, `rollout-2026-12-19T10-00-00-${ID(1)}.jsonl`);
		writeFileSync(parent, jsonl([{ ...meta(vault), timestamp: started, payload: { ...meta(vault).payload, timestamp: started } }, ...current]));
		const quiet = new Date(Date.now() - 2 * 86_400_000);
		const child = join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`);
		utimesSync(child, quiet, quiet);
		const s = store(home, vault);
		await s.poll();
		const m = s.get(ID(1))!.model;
		expect(m.agents.has(`codex-${ID(2)}`)).toBe(true);
		expect(m.codexThreads?.map((t) => t.agentId)).toEqual(["main", `codex-${ID(2)}`]);
	});

	it("rebuilds a session when a thread is replaced, without repeating what was shown", async () => {
		const { home, vault, day } = codexHome();
		const s = store(home, vault);
		await s.poll();
		const prompts = () => s.get(ID(4))!.model.events.filter((e) => e.kind === "prompt").map((e) => e.text);
		expect(prompts()).toEqual(["From the archive"]);
		// The archive is rewritten with more in it (the thread was opened again, then archived again).
		writeFileSync(
			join(day, `rollout-2026-12-19T10-03-00-${ID(4)}.jsonl.zst`),
			zlib.zstdCompressSync(Buffer.from(jsonl([meta(vault), item(2, { type: "UserMessage", id: "z", content: [{ type: "text", text: "From the archive" }] }), item(3, { type: "UserMessage", id: "z2", content: [{ type: "text", text: "And more" }] })]))),
		);
		await s.poll();
		expect(prompts()).toEqual(["From the archive", "And more"]);
		// A sub-agent's thread compressed: read from the archive, not added again.
		const plain = join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`);
		const text = await fsp.readFile(plain);
		rmSync(plain);
		writeFileSync(plain + ".zst", zlib.zstdCompressSync(text));
		await s.poll();
		const m = s.get(ID(1))!.model;
		expect([...m.tools.values()].filter((c) => c.agentId === `codex-${ID(2)}`)).toHaveLength(1);
		expect(m.codexThreads?.[1].zst).toBe(true);
	});

	it("reads a long thread from its tail with the state the skipped part left", async () => {
		const { home, vault, day } = codexHome();
		const now = Date.now();
		const tAt = (s: number) => new Date(now - 60_000 + s * 1000).toISOString();
		const filler = (i: number) => ({ timestamp: tAt(2), type: "response_item", payload: { type: "reasoning", encrypted_content: "x".repeat(4000) + i } });
		const lines = [
			{ ...meta(vault), timestamp: tAt(0), payload: { ...meta(vault).payload, timestamp: tAt(0) } },
			{ timestamp: tAt(0), type: "turn_context", payload: { model: "gpt-6-luna" } },
			{ timestamp: tAt(0), type: "event_msg", payload: { type: "task_started" } },
			{ timestamp: tAt(1), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u", content: [{ type: "text", text: "The very first prompt" }] } } },
			...Array.from({ length: Math.ceil(INITIAL_TAIL_BYTES / 4000) + 50 }, (_, i) => filler(i)),
			// The wrapper of a command, then its item, within the tail.
			{ timestamp: tAt(30), type: "response_item", payload: { type: "custom_tool_call", call_id: "w1", name: "exec", input: "run" } },
			{ timestamp: tAt(31), type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "c9", command: "ls", aggregated_output: "", exit_code: 0, status: "completed" } } },
			{ timestamp: tAt(31), type: "response_item", payload: { type: "custom_tool_call_output", call_id: "w1", output: "done" } },
		];
		writeFileSync(join(day, `rollout-2026-12-19T12-00-00-${ID(7)}.jsonl`), jsonl(lines));
		const s = store(home, vault);
		await s.poll();
		const v = s.get(ID(7))!;
		expect(v.model.model).toBe("gpt-6-luna");
		expect(v.model.agents.get("main")!.turnOpen).toBe(true);
		expect(v.model.firstPrompt).toBe("The very first prompt");
		// Nothing left pending: the wrapper's call belongs to the item format and isn't shown.
		expect([...v.model.tools.values()].map((c) => [c.name, c.end !== undefined])).toEqual([["Bash", true]]);
		expect(v.state).toBe("working");
	});

	it("records the client that started a thread, for where it runs, and keeps it in replay", async () => {
		const { home, vault, day } = codexHome();
		writeFileSync(join(day, `rollout-2026-12-19T10-05-00-${ID(5)}.jsonl`), jsonl([meta(vault, { originator: "claudian" }), item(1, { type: "UserMessage", id: "u", content: [{ type: "text", text: "Hi" }] })]));
		const s = store(home, vault);
		await s.poll();
		const m = s.get(ID(5))!.model;
		expect(m.entrypoint).toBe("claudian");
		expect(parseHead(JSON.stringify(meta(vault, { originator: "Codex Desktop" })))?.originator).toBe("Codex Desktop");
		const p = new ReplayPlayer(buildTimeline(await loadSessionSource(m)), { id: m.id, provider: m.provider, entrypoint: m.entrypoint, file: m.file, projectDir: m.projectDir, limits: m.limits, leadName: "Lead" });
		expect(p.seek(p.timeline.duration).entrypoint).toBe("claudian");
	});

	it("keeps a sub-agent's calls apart from the lead's when their ids are the same", async () => {
		const { home, vault, day } = codexHome();
		// The sub-agent's command has the same item id as one of the lead's ("c1").
		writeFileSync(
			join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`),
			jsonl([
				meta(vault, { timestamp: at(3), source: { subagent: { thread_spawn: { parent_thread_id: ID(1), agent_role: "explorer", agent_path: "root/list-notes" } } } }),
				item(4, { type: "CommandExecution", id: "c1", command: "pwd", aggregated_output: "/sub", exit_code: 0, status: "completed" }),
			]),
		);
		const s = store(home, vault);
		await s.poll();
		const m = s.get(ID(1))!.model;
		expect(m.tools.get("c1")).toMatchObject({ agentId: "main", input: { command: "ls notes" }, result: "a.md\nb.md" });
		expect(m.tools.get(`codex-${ID(2)}/c1`)).toMatchObject({ agentId: `codex-${ID(2)}`, input: { command: "pwd" }, result: "/sub" });
		// Replay reads the same ids.
		const end = new ReplayPlayer(buildTimeline(await loadSessionSource(m)), { id: m.id, provider: m.provider, file: m.file, projectDir: m.projectDir, limits: m.limits, leadName: "Lead" });
		const replayed = end.seek(end.timeline.duration);
		expect([...replayed.tools.keys()].sort()).toEqual([...m.tools.keys()].sort());
	});

	it("marks a call Codex refused as malformed as failed, and keeps its retry open until answered", () => {
		const q = (id: string, args: unknown) => raw(1, { type: "function_call", call_id: id, name: "request_user_input_async", arguments: JSON.stringify(args) });
		const records = [
			ev(0, { type: "task_started" }),
			item(0.5, { type: "UserMessage", id: "u", content: [{ type: "text", text: "Ask me" }] }),
			q("q1", { questions: [{ title: "Go on?", question: "x", options: ["yes", "no"] }] }),
			raw(1, { type: "function_call_output", call_id: "q1", output: "failed to parse function arguments: unknown field `question`" }),
			q("q2", { questions: [{ title: "Go on?", options: ["yes", "no"] }] }),
			raw(1, { type: "function_call_output", call_id: "q2", output: '{"accepted":true}' }),
		];
		const m = model(records);
		expect([...m.tools.values()].map((c) => [c.name, !!c.isError])).toEqual([
			["AskUserQuestion", true],
			["AskUserQuestion", false],
		]);
		// Accepted is not answered: the question waits for the person, who answers by typing.
		expect([...m.tools.values()].map((c) => c.end === undefined)).toEqual([false, true]);
		expect(classify(m, T0 + 20_000)).toBe("needs-you");
		const answered = model([...records, item(25, { type: "UserMessage", id: "u2", content: [{ type: "text", text: "yes" }] })]);
		expect([...answered.tools.values()].every((c) => c.end !== undefined)).toBe(true);
	});

	it("leaves out the parent's history a forked sub-agent starts with, though Codex stamps it with the fork's time", async () => {
		const { home, vault, day } = codexHome();
		// As Codex writes a fork: the parent's history copied just after the thread's start, then the
		// sub-agent's own part from the line `subagent_history_start_ordinal` names.
		const copy = [
			ev(3.005, { type: "task_started" }),
			raw(3.006, { type: "custom_tool_call", call_id: "w1", name: "exec", input: "list" }),
			raw(3.006, { type: "function_call", call_id: "w2", name: "wait", arguments: "{}" }),
			raw(3.007, { type: "function_call", call_id: "q1", name: "request_user_input_async", arguments: JSON.stringify({ questions: [{ title: "Go on?", options: ["yes", "no"] }] }) }),
			item(3.007, { type: "Reasoning", id: "r1" }),
			ev(3.008, { type: "turn_aborted" }),
		];
		const own = [
			ev(3.08, { type: "thread_settings_applied" }),
			ev(3.09, { type: "task_started" }),
			// Before the sub-agent's first item of its own: its format comes from the copy.
			raw(3.1, { type: "custom_tool_call", call_id: "w3", name: "exec", input: "read" }),
			item(4, { type: "CommandExecution", id: "c9", command: "cat scratch.md", aggregated_output: "- a", exit_code: 0, status: "completed" }),
			ev(4.5, { type: "task_complete" }),
		];
		writeFileSync(
			join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`),
			jsonl([
				meta(vault, {
					timestamp: at(3),
					subagent_history_start_ordinal: 1 + copy.length,
					source: { subagent: { thread_spawn: { parent_thread_id: ID(1), agent_path: "/root/count" } } },
				}),
				...copy,
				...own,
			]),
		);
		const s = store(home, vault);
		await s.poll();
		const m = s.get(ID(1))!.model;
		const sub = [...m.tools.values()].filter((c) => c.agentId === `codex-${ID(2)}`);
		expect(sub.map((c) => c.name)).toEqual(["Bash"]);
		expect(m.agents.get(`codex-${ID(2)}`)?.finished).toBe(true);
	});

	it("reads the time a forked sub-agent's own part starts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cc-fork-"));
		const f = join(dir, "t.jsonl");
		writeFileSync(f, jsonl([meta("/v"), ev(1, { type: "a" }), ev(2, { type: "b" }), { type: "no-time" }]));
		expect([await forkStart(f, false, 2), await forkStart(f, false, 9)]).toEqual([T0 + 2000, undefined]);
		expect(await forkStart(f, false, 3)).toBeNaN();
		rmSync(dir, { recursive: true, force: true });
	});

	it("leaves a sub-agent thread that can't be decoded out of replay and recaps", async () => {
		const { home, vault, day } = codexHome();
		const plain = join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`);
		const text = await fsp.readFile(plain, "utf8");
		rmSync(plain);
		// The first line decodes; the body is cut off.
		const whole = zlib.zstdCompressSync(Buffer.from(text + jsonl(Array.from({ length: 3000 }, (_, i) => item(5, { type: "AgentMessage", id: `m${i}`, content: [{ type: "text", text: `${i} ${"y".repeat(i % 89)}` }] })))));
		writeFileSync(plain + ".zst", whole.subarray(0, Math.floor(whole.length * 0.6)));
		const s = store(home, vault);
		await s.poll();
		const m = s.get(ID(1))!.model;
		expect(m.codexThreads?.map((t) => t.agentId)).toEqual(["main"]);
		expect((await loadSessionSource(m)).subs).toEqual([]);
	});

	it("keeps thread heads for files that exist and drops those that don't, without flushing the rest", async () => {
		const { home, vault, day } = codexHome();
		const s = store(home, vault);
		await s.poll();
		const heads = (s as unknown as { codexHeads: Map<string, unknown> }).codexHeads;
		const gone = join(day, `rollout-2026-12-19T10-02-00-${ID(3)}.jsonl`);
		heads.set(gone, { child: false });
		rmSync(gone);
		const kept = [...heads.keys()].filter((k) => k !== gone);
		await s.poll();
		expect(heads.has(gone)).toBe(false);
		for (const k of kept) expect(heads.has(k)).toBe(true);
	});

	it("reads the record at the exact start of a long thread's tail into its state", async () => {
		const { home, vault, day } = codexHome();
		const now = Date.now();
		const tAt = (s: number) => new Date(now - 60_000 + s * 1000).toISOString();
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		const prefix = line({ ...meta(vault), timestamp: tAt(0), payload: { ...meta(vault).payload, timestamp: tAt(0) } }) + line({ timestamp: tAt(0), type: "event_msg", payload: { type: "task_started" } });
		// The record at the boundary sets the model; the tail after it only has an answer.
		const boundary = line({ timestamp: tAt(1), type: "turn_context", payload: { model: "boundary-model" } });
		const answer = line({ timestamp: tAt(30), type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "a", phase: "commentary", content: [{ type: "text", text: "Working on it" }] } } });
		// JsonlTail starts at size - INITIAL_TAIL_BYTES - 1: make the boundary record start exactly there.
		const pad = (n: number) => line({ timestamp: tAt(2), type: "response_item", payload: { type: "reasoning", encrypted_content: "z".repeat(n) } });
		const padBase = Buffer.byteLength(pad(0));
		const after = INITIAL_TAIL_BYTES + 1 - Buffer.byteLength(boundary) - Buffer.byteLength(answer);
		const filler = pad(after - padBase);
		const before = Array.from({ length: 40 }, () => pad(10_000)).join("");
		const file = join(day, `rollout-2026-12-19T12-30-00-${ID(8)}.jsonl`);
		writeFileSync(file, prefix + before + boundary + filler + answer);
		const size = Buffer.byteLength(prefix + before + boundary + filler + answer);
		expect(size - INITIAL_TAIL_BYTES - 1).toBe(Buffer.byteLength(prefix + before));
		const s = store(home, vault);
		await s.poll();
		expect(s.get(ID(8))!.model.model).toBe("boundary-model");
	});

	it("applies a tail batch once the reads before it succeed, after a failed attempt", async () => {
		const { home, vault, day } = codexHome();
		const now = Date.now();
		const tAt = (s: number) => new Date(now - 60_000 + s * 1000).toISOString();
		const lines = [
			{ ...meta(vault), timestamp: tAt(0), payload: { ...meta(vault).payload, timestamp: tAt(0) } },
			...Array.from({ length: Math.ceil(INITIAL_TAIL_BYTES / 4000) + 50 }, (_, i) => ({ timestamp: tAt(1), type: "response_item", payload: { type: "reasoning", encrypted_content: "x".repeat(4000) + i } })),
			{ timestamp: tAt(30), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u", content: [{ type: "text", text: "Late prompt" }] } } },
		];
		const file = join(day, `rollout-2026-12-19T13-00-00-${ID(9)}.jsonl`);
		writeFileSync(file, jsonl(lines));
		const reader = new CodexThreadReader({ id: ID(9), path: file, mtimeMs: 0, size: 0, zst: false }, { child: false, cwd: vault });
		const realOpen = fsp.open.bind(fsp);
		let opens = 0;
		const spy = vi.spyOn(fsp, "open").mockImplementation(((p: string, ...a: unknown[]) => {
			// The tail's own read succeeds; the read of what's before it fails once.
			if (String(p) === file && ++opens === 2) return Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES", syscall: "open" }));
			return (realOpen as (...x: unknown[]) => unknown)(p, ...a);
		}) as typeof fsp.open);
		const got: Record<string, unknown>[] = [];
		await expect(reader.read((r) => got.push(r))).rejects.toThrow("EACCES");
		expect(got).toEqual([]);
		await reader.read((r) => got.push(r));
		spy.mockRestore();
		expect(got.filter((r) => r.type === "user").map((r) => (r.message as { content: unknown }).content)).toEqual(["Late prompt"]);
	});

	it("rebuilds a session without an archive found corrupt after some of it was applied", async () => {
		const { home, vault, day } = codexHome();
		const plain = join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`);
		rmSync(plain);
		// The sub-agent asked a question, then the archive breaks off.
		const body = jsonl([
			meta(vault, { timestamp: at(3), source: { subagent: { thread_spawn: { parent_thread_id: ID(1), agent_role: "explorer", agent_path: "root/list-notes" } } } }),
			raw(4, { type: "function_call", call_id: "q9", name: "request_user_input", arguments: JSON.stringify({ questions: [{ question: "Which?" }] }) }),
		]);
		// The question's line is whole; the archive breaks off in the next one.
		writeFileSync(plain + ".zst", zlib.zstdCompressSync(Buffer.from(body + '{"timestamp":"2026')));
		const s = store(home, vault);
		await s.poll();
		const m = s.get(ID(1))!.model;
		expect(m.agents.has(`codex-${ID(2)}`)).toBe(false);
		expect([...m.tools.keys()].some((k) => k.includes("q9"))).toBe(false);
		expect(s.get(ID(1))!.state).not.toBe("needs-you");
		// Fixed later: read again.
		writeFileSync(plain + ".zst", zlib.zstdCompressSync(Buffer.from(body)));
		await s.poll();
		expect(s.get(ID(1))!.model.agents.has(`codex-${ID(2)}`)).toBe(true);
	});

	it("drops a sub-agent whose thread was deleted", async () => {
		const { home, vault, day } = codexHome();
		const s = store(home, vault);
		await s.poll();
		expect(s.get(ID(1))!.model.agents.has(`codex-${ID(2)}`)).toBe(true);
		rmSync(join(day, `rollout-2026-12-19T10-01-00-${ID(2)}.jsonl`));
		await s.poll();
		const m = s.get(ID(1))!.model;
		expect(m.agents.has(`codex-${ID(2)}`)).toBe(false);
		expect([...m.tools.values()].some((c) => c.agentId === `codex-${ID(2)}`)).toBe(false);
	});

	it("notices a thread rewritten in place, even when it didn't shrink", async () => {
		const { home, vault, day } = codexHome();
		const s = store(home, vault);
		await s.poll();
		const f = join(day, `rollout-2026-12-19T10-03-30-${ID(5)}.jsonl`);
		writeFileSync(f, jsonl([meta(vault), item(1, { type: "UserMessage", id: "a", content: [{ type: "text", text: "First version" }] })]));
		await s.poll();
		expect(s.get(ID(5))!.model.firstPrompt).toBe("First version");
		// Rewritten with other content, longer than before.
		writeFileSync(f, jsonl([meta(vault), item(1, { type: "UserMessage", id: "b", content: [{ type: "text", text: "Second version, longer" }] })]));
		await s.poll();
		const prompts = s.get(ID(5))!.model.events.filter((e) => e.kind === "prompt").map((e) => e.text);
		expect(prompts).toEqual(["Second version, longer"]);
	});

	it("replays a Codex session with no readable threads as empty, not as a Claude transcript", async () => {
		const m = newSession("x", join(root, "binary.jsonl.zst"), root);
		m.provider = "codex";
		writeFileSync(m.file, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 1, 2]));
		const src = await loadSessionSource(m);
		expect(src).toEqual({ main: [], subs: [], bytes: 0 });
	});

	it("prunes a sub-agent's calls whose events were evicted while pending, once they complete", () => {
		const m = model([]);
		m.agents.set("codex-s", { ...m.agents.get("main")!, id: "codex-s", isMain: false, name: "s" });
		// The lead's newer events fill the list first.
		const lead = new CodexTranslator("/v");
		for (let i = 0; i < 700; i++) for (const r of lead.translate(item(100 + i, { type: "AgentMessage", id: `a${i}`, content: [{ type: "text", text: `n${i}` }] }))) applyRecord(m, r);
		// Then the sub-agent's older call (evicted on arrival), and its result.
		const sub = new CodexTranslator("/v", undefined, "codex-s");
		for (const r of sub.translate(raw(1, { type: "function_call", call_id: "k", name: "shell", arguments: JSON.stringify({ command: ["ls"] }) }))) applyRecord(m, r, "codex-s");
		expect(m.tools.has("codex-s/k")).toBe(true); // pending: kept
		for (const r of sub.translate(raw(2, { type: "function_call_output", call_id: "k", output: "x" }))) applyRecord(m, r, "codex-s");
		expect(m.tools.has("codex-s/k")).toBe(false);
	});

	describe("a long thread whose skipped part has no item or turn event (#77)", () => {
		/** A thread of `fillerBytes` of raw records (no items, no turn events) between its start and its tail. */
		function longThread(vault: string, day: string, id: string, tail: Record<string, unknown>[], fillerBytes = INITIAL_TAIL_BYTES + 3 * 1024 * 1024) {
			const now = Date.now();
			const tAt = (s: number) => new Date(now - 60_000 + s * 1000).toISOString();
			const filler = (i: number) => ({ timestamp: tAt(2), type: "response_item", payload: { type: "reasoning", encrypted_content: "x".repeat(4000) + i } });
			const lines = [
				{ ...meta(vault), timestamp: tAt(0), payload: { ...meta(vault).payload, timestamp: tAt(0) } },
				{ timestamp: tAt(0), type: "turn_context", payload: { model: "gpt-6-luna" } },
				{ timestamp: tAt(0), type: "event_msg", payload: { type: "task_started" } },
				// As in real threads, the first prompt is an item near the start: the only one before the tail.
				{ timestamp: tAt(1), type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u", content: [{ type: "text", text: "Go" }] } } },
				...Array.from({ length: Math.ceil(fillerBytes / 4000) }, (_, i) => filler(i)),
				...tail.map((r) => ({ ...r, timestamp: tAt(Number(r.timestamp)) })),
			];
			writeFileSync(join(day, `rollout-2026-12-19T14-00-00-${id}.jsonl`), jsonl(lines));
			return now;
		}
		const wrapper = { timestamp: 50, type: "response_item", payload: { type: "custom_tool_call", call_id: "w1", name: "exec", input: "run" } };
		const command = { timestamp: 51, type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "c9", command: "ls", aggregated_output: "", exit_code: 0, status: "completed" } } };
		const output = { timestamp: 51, type: "response_item", payload: { type: "custom_tool_call_output", call_id: "w1", output: "done" } };

		it("shows a command once, not also its raw wrapper", async () => {
			const { home, vault, day } = codexHome();
			longThread(vault, day, ID(7), [wrapper, command, output]);
			const s = store(home, vault);
			await s.poll();
			expect([...s.get(ID(7))!.model.tools.values()].map((c) => c.name)).toEqual(["Bash"]);
		});

		it("doesn't raise a permission alert for a raw wrapper still running", async () => {
			const { home, vault, day } = codexHome();
			// The wrapper ran 50 s ago and its command hasn't finished: no item, no output yet.
			longThread(vault, day, ID(8), [{ ...wrapper, timestamp: 10 }]);
			const s = store(home, vault);
			await s.poll();
			const v = s.get(ID(8))!;
			expect(v.model.tools.size).toBe(0);
			expect(v.state).not.toBe("needs-you");
		});

		it("still sees a turn opened before the primed part as open", async () => {
			const { home, vault, day } = codexHome();
			longThread(vault, day, ID(9), [{ timestamp: 55, type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", id: "a", phase: "commentary", content: [{ type: "text", text: "Still going" }] } } }]);
			const s = store(home, vault);
			await s.poll();
			const v = s.get(ID(9))!;
			expect(v.model.agents.get("main")!.turnOpen).toBe(true);
			expect(v.model.model).toBe("gpt-6-luna");
			expect(v.state).toBe("working");
		});
	});

	it("reads no Codex sessions when they are turned off", async () => {
		const { home, vault } = codexHome();
		const s = store(home, vault, false);
		await s.poll();
		expect(s.sessions()).toEqual([]);
	});

	it("keeps one file per thread, preferring the plain one while it is being compressed", async () => {
		const { home } = codexHome();
		const day = dayDir(home);
		writeFileSync(join(day, `rollout-2026-12-19T10-00-00-${ID(1)}.jsonl.zst`), zlib.zstdCompressSync(Buffer.from("")));
		const files = await listRollouts(home);
		expect(files.filter((f) => f.id === ID(1)).map((f) => f.zst)).toEqual([false]);
	});

	it("replays and recaps a Codex session from its threads", async () => {
		const { home, vault } = codexHome();
		const s = store(home, vault);
		await s.poll();
		const m = s.get(ID(1))!.model;
		const src = await loadSessionSource(m);
		const timeline = buildTimeline(src);
		const player = new ReplayPlayer(timeline, { id: m.id, provider: m.provider, file: m.file, projectDir: m.projectDir, limits: m.limits, leadName: "Lead" });
		const end = player.seek(timeline.duration);
		expect(end.provider).toBe("codex");
		const names = (x: SessionModel) => [...x.tools.keys()].sort();
		expect(names(end)).toEqual(names(m));
		const recap = collectRecap(timeline.entries, end, "Tidy notes");
		expect(recap.prompts.map((p) => p.text)).toEqual(["Tidy the notes"]);
		expect(recap.provider).toBe("codex");
		expect(recap.models).toEqual(["gpt-5-codex"]);
		expect(recap.tools.get("Bash")).toEqual({ calls: 3, failed: 1 });
		expect(recap.files.map((f) => [f.path, f.edits])).toEqual([
			[join(vault, "notes", "a.md"), 1],
			[join(vault, "notes", "c.md"), 1],
		]);
		expect(recap.agents.map((a) => a.name)).toEqual(["list-notes"]);
	});
});

describe("Codex: reading files", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "cc-codex-files-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(root, { recursive: true, force: true });
	});

	it("reads whole lines starting in a range, finishing the one that crosses its end", async () => {
		const f = join(root, "t.jsonl");
		writeFileSync(f, "aaaa\nbbbbbbbb\ncccc\ndddd\n");
		// Bytes: aaaa\n = 0–4, bbbbbbbb\n = 5–13, cccc\n = 14–18, dddd\n = 19–23.
		expect(await readLines(f, 0, 7)).toEqual(["aaaa", "bbbbbbbb"]);
		expect(await readLines(f, 2, 15)).toEqual(["bbbbbbbb", "cccc"]);
		expect(await readLines(f, 5, 14)).toEqual(["bbbbbbbb"]);
		expect(await readLines(join(root, "missing"), 0, 10)).toEqual([]);
	});

	it("walks every rollout only once a minute, and in between only recent folders and files", async () => {
		const home = join(root, "codex");
		const oldDay = join(home, "sessions", "2020", "01", "02");
		const today = new Date();
		const newDay = join(home, "sessions", String(today.getFullYear()), String(today.getMonth() + 1).padStart(2, "0"), String(today.getDate()).padStart(2, "0"));
		mkdirSync(oldDay, { recursive: true });
		mkdirSync(newDay, { recursive: true });
		const oldFile = join(oldDay, "rollout-x-0199aaaa-0000-7000-8000-0000000000a1.jsonl");
		writeFileSync(oldFile, "{}\n");
		const past = new Date(Date.now() - 30 * 86_400_000);
		utimesSync(oldFile, past, past);
		const index = new RolloutIndex();
		const now = Date.now();
		const cutoff = now - 86_400_000;
		expect((await index.list(home, cutoff, now)).map((f) => f.id)).toEqual(["0199aaaa-0000-7000-8000-0000000000a1"]);

		const stat = vi.spyOn(fsp, "stat");
		const readdir = vi.spyOn(fsp, "readdir");
		writeFileSync(join(newDay, "rollout-y-0199aaaa-0000-7000-8000-0000000000a2.jsonl"), "{}\n");
		const quick = await index.list(home, cutoff, now + 1000);
		expect(quick.map((f) => f.id).sort()).toEqual(["0199aaaa-0000-7000-8000-0000000000a1", "0199aaaa-0000-7000-8000-0000000000a2"]);
		expect(stat.mock.calls.map((c) => String(c[0]))).not.toContain(oldFile);
		expect(readdir.mock.calls.map((c) => String(c[0]))).not.toContain(join(home, "sessions", "2020"));

		// The old thread resumed: noticed at the next full walk.
		utimesSync(oldFile, new Date(), new Date());
		const full = await index.list(home, cutoff, now + FULL_SCAN_MS + 1000);
		expect(full.find((f) => f.path === oldFile)!.mtimeMs).toBeGreaterThan(cutoff);
	});

	it("skips a compressed thread it can't decode, until the file changes", async () => {
		const f = join(root, "rollout-x-0199aaaa-0000-7000-8000-0000000000b1.jsonl.zst");
		writeFileSync(f, Buffer.from("garbage"));
		const reader = new CodexThreadReader({ id: "b1", path: f, mtimeMs: 0, size: 7, zst: true }, { child: false, cwd: "/v" });
		expect(await reader.read(() => {})).toBe(0);
		expect(reader.bad).toBe(true);
		writeFileSync(f, zlib.zstdCompressSync(Buffer.from(JSON.stringify(item(1, { type: "UserMessage", id: "u", content: "hi" })) + "\n")));
		expect(await reader.stale()).toBe(true);
	});
	it("finds a recently active thread in an older folder once it is compressed, between full walks", async () => {
		const home = join(root, "codex");
		const oldDay = join(home, "sessions", "2020", "01", "02");
		mkdirSync(oldDay, { recursive: true });
		const plain = join(oldDay, "rollout-x-0199aaaa-0000-7000-8000-0000000000c1.jsonl");
		writeFileSync(plain, "{}\n");
		const index = new RolloutIndex();
		const now = Date.now();
		const cutoff = now - 86_400_000;
		expect((await index.list(home, cutoff, now)).map((f) => f.zst)).toEqual([false]);
		rmSync(plain);
		writeFileSync(plain + ".zst", zlib.zstdCompressSync(Buffer.from("{}\n")));
		const quick = await index.list(home, cutoff, now + 1000);
		expect(quick.map((f) => [f.path, f.zst])).toEqual([[plain + ".zst", true]]);
	});

	it("streams an archive's lines, including those split across chunks", async () => {
		const f = join(root, "a.jsonl.zst");
		const lines = Array.from({ length: 20_000 }, (_, i) => `{"n":${i},"pad":"${"é".repeat(i % 50)}"}`);
		writeFileSync(f, zlib.zstdCompressSync(Buffer.from(lines.join("\n") + "\n")));
		const got: string[] = [];
		await streamZstLines(f, (l) => got.push(l));
		expect(got).toEqual(lines);
		await expect(streamZstLines(f, () => {}, 1000)).rejects.toBeInstanceOf(CodexTooLarge);
	});

	it("reports an archive too large to replay as too large, not as a decoding error", async () => {
		const f = join(root, "rollout-x-0199aaaa-0000-7000-8000-0000000000d1.jsonl.zst");
		writeFileSync(f, zlib.zstdCompressSync(Buffer.from(JSON.stringify(item(1, { type: "AgentMessage", id: "a", content: "x".repeat(200_000) })) + "\n")));
		await expect(readZstText(f, 50_000)).rejects.toBeInstanceOf(CodexTooLarge);
		await expect(loadCodexSource([{ agentId: "main", path: f, zst: true }], 50_000)).rejects.toBeInstanceOf(ReplayTooLarge);
	});

	it("names the agent in alerts and the board by provider", () => {
		const v = (provider?: "codex") => ({ model: { provider } }) as never;
		expect(agentName(v())).toBe("Claude");
		expect(agentName(v("codex"))).toBe("Codex");
		expect(boardTitle({ codexEnabled: false } as never)).toBe("Claude sessions");
		expect(boardTitle({ codexEnabled: true } as never)).toBe("Agent sessions");
	});
	it("counts a plain thread by what was read, if it grew after the size check", async () => {
		const f = join(root, "rollout-x-0199aaaa-0000-7000-8000-0000000000e1.jsonl");
		writeFileSync(f, JSON.stringify(item(1, { type: "UserMessage", id: "u", content: "x" })) + "\n");
		const real = fsp.readFile.bind(fsp);
		// The thread grows between the stat and the read.
		vi.spyOn(fsp, "readFile").mockImplementation((async (p: string, ...a: unknown[]) => {
			const text = (await (real as (...x: unknown[]) => Promise<string>)(p, ...a)) as string;
			return String(p) === f ? text + JSON.stringify(item(2, { type: "AgentMessage", id: "a", content: "y".repeat(5000) })) + "\n" : text;
		}) as typeof fsp.readFile);
		await expect(loadCodexSource([{ agentId: "main", path: f, zst: false }], 1000)).rejects.toBeInstanceOf(ReplayTooLarge);
	});
});
