import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import * as zlib from "zlib";

import { CodexTranslator, inVaultFolder, listRollouts, parseHead, typedText } from "../src/data/codex";
import { applyRecord, newSession } from "../src/data/transcript";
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
		expect(calls[2].input).toMatchObject({ file_path: "notes/a.md", old_string: "old line", new_string: "new line" });
		expect(calls[3].input).toMatchObject({ file_path: "notes/c.md", content: "hello\n" });
		expect(m.lastSay).toBe("Done: tidied a.md and added c.md.");
		const lead = m.agents.get("main")!;
		expect(lead.contextTokens).toBe(50_000);
		expect(lead.outputTokens).toBe(800);
		expect(contextUsage(lead.contextTokens, lead.model, undefined, lead.contextWindow)?.window).toBe(272_000);
		expect(m.cwd).toBe("C:\\vault");
		expect(m.turnOpen).toBe(false);
		expect(classify(m, T0 + 30_000)).toBe("waiting");
	});

	it("counts a session as working while a turn is open, even through a long silent command", () => {
		const m = model(current.slice(0, 5));
		expect(m.turnOpen).toBe(true);
		// Codex writes a command only once it's done: two minutes in, nothing new, still its turn.
		expect(classify(m, T0 + 120_000)).toBe("working");
		for (const r of new CodexTranslator().translate(ev(130, { type: "turn_aborted" }))) applyRecord(m, r);
		expect(m.turnOpen).toBe(false);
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
		expect(calls[1].input).toMatchObject({ file_path: "a.md", old_string: "[[old]]", new_string: "[[new]]" });
		expect(calls[2].input).toMatchObject({ file_path: "b.md", content: "fresh" });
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
		expect(head).toEqual({ cwd: "/v", child: true, parentId: "aaaa", born: T0 + 30_000, nickname: "Ada", role: "explorer", task: "find-links" });
		expect(parseHead(JSON.stringify(meta("/v")))).toEqual({ cwd: "/v", child: false });
		expect(parseHead("{ not json")).toBeUndefined();
	});

	it("matches the vault folder and folders inside it, ignoring case only for Windows paths", () => {
		expect(inVaultFolder("c:/Vault/sub", "C:\\vault")).toBe(true);
		expect(inVaultFolder("C:\\vault", "C:\\vault\\")).toBe(true);
		expect(inVaultFolder("C:\\vault2", "C:\\vault")).toBe(false);
		expect(inVaultFolder("/home/me/Vault", "/home/me/vault")).toBe(false);
		expect(inVaultFolder(undefined, "/v")).toBe(false);
	});
});

describe("Codex: sessions in the store", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "cc-codex-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const ID = (n: number) => `0199aaaa-0000-7000-8000-00000000000${n}`;
	const jsonl = (recs: unknown[]) => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

	function codexHome() {
		const home = join(root, "codex");
		const day = join(home, "sessions", "2026", "12", "19");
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
		return { home, vault };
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

	it("reads no Codex sessions when they are turned off", async () => {
		const { home, vault } = codexHome();
		const s = store(home, vault, false);
		await s.poll();
		expect(s.sessions()).toEqual([]);
	});

	it("keeps one file per thread, preferring the plain one while it is being compressed", async () => {
		const { home } = codexHome();
		const day = join(home, "sessions", "2026", "12", "19");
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
