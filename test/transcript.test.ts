import { describe, expect, it } from "vitest";
import { JsonlTail, applyRecord, newSession, registerSubagent, userPromptText } from "../src/data/transcript";

const T0 = Date.parse("2026-12-16T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

function user(content: unknown, s: number, extra: Record<string, unknown> = {}) {
	return { type: "user", timestamp: at(s), cwd: "O:\\pkms", message: { role: "user", content }, ...extra };
}
function assistant(content: unknown[], s: number, id = "m" + s, stop: string | null = "end_turn", usage = { input_tokens: 10, output_tokens: 5 }) {
	return { type: "assistant", timestamp: at(s), message: { id, role: "assistant", model: "claude-opus-5-5", content, stop_reason: stop, usage } };
}

describe("JsonlTail.feed", () => {
	it("holds back a partial line until it is completed", () => {
		const t = new JsonlTail("x");
		expect(t.feed('{"a":1}\n{"b":')).toEqual([{ a: 1 }]);
		expect(t.feed('2}\n')).toEqual([{ b: 2 }]);
	});
	it("skips corrupt lines and a cut first line", () => {
		const t = new JsonlTail("x");
		expect(t.feed('ial":1}\nnot json\n{"ok":true}\n', true)).toEqual([{ ok: true }]);
	});
});

describe("applyRecord", () => {
	it("pairs tool_use with tool_result and records the prompt", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, user("Fix the build", 0));
		applyRecord(m, assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run build" } }], 1, "m1", "tool_use"));
		expect(m.tools.get("t1")?.end).toBeUndefined();
		applyRecord(m, user([{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "error TS2322" }], is_error: true }], 4));
		const call = m.tools.get("t1")!;
		expect(call.end).toBe(T0 + 4000);
		expect(call.isError).toBe(true);
		expect(call.result).toContain("TS2322");
		expect(m.firstPrompt).toBe("Fix the build");
		expect(m.lastRole).toBe("user");
		expect(m.events.map((e) => e.kind)).toEqual(["prompt", "tool"]);
	});

	it("ignores injected system text and meta records as prompts", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, user("<system-reminder>x</system-reminder>", 0));
		applyRecord(m, user("hello", 1, { isMeta: true }));
		expect(m.events).toHaveLength(0);
		expect(m.firstPrompt).toBeUndefined();
	});

	it("tells harness tags from markup the person typed, and skips compaction summaries", () => {
		for (const text of ["<command-name>/clear</command-name>", "<local-command-stdout>x</local-command-stdout>", "<task-notification>\n<id>1</id>", "<user_memory_input>x"])
			expect(userPromptText(user(text, 0)), text).toBeUndefined();
		for (const text of ["<div>Make this a flexbox</div>", "<App /> won't render", "<b>bold</b> please"]) expect(userPromptText(user(text, 0)), text).toBe(text);
		expect(userPromptText(user("This session is being continued…", 0, { isCompactSummary: true }))).toBeUndefined();
	});

	it("counts output tokens once per message id across split records", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, assistant([{ type: "thinking", thinking: "" }], 1, "m1", "tool_use"));
		applyRecord(m, assistant([{ type: "text", text: "Done?" }], 1, "m1", "end_turn"));
		expect(m.agents.get("main")!.outputTokens).toBe(5);
		expect(m.lastSay).toBe("Done?");
	});

	it("clips stored text to the session's limits, 0 meaning none", () => {
		const long = "x".repeat(50);
		const m = newSession("s1", "f", "d", { messageChars: 10, resultChars: 20 });
		applyRecord(m, user(long, 0));
		applyRecord(m, assistant([{ type: "tool_use", id: "t", name: "Read", input: {} }], 1, "m1", "tool_use"));
		applyRecord(m, user([{ type: "tool_result", tool_use_id: "t", content: long }], 2));
		expect(m.events[0].text).toBe("x".repeat(10) + "\n…");
		expect(m.tools.get("t")!.result).toBe("x".repeat(20) + "\n…");
		const u = newSession("s2", "f", "d", { messageChars: 0, resultChars: 0 });
		applyRecord(u, user(long, 0));
		expect(u.events[0].text).toBe(long);
	});

	it("uses ai-title records as the session title", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, { type: "ai-title", aiTitle: "Claudian companion plugin" });
		expect(m.title).toBe("Claudian companion plugin");
	});

	it("links sub-agents to the tool call that spawned them", () => {
		const m = newSession("s1", "f", "d");
		applyRecord(m, assistant([{ type: "tool_use", id: "spawn", name: "Agent", input: { subagent_type: "Explore" } }], 1, "m1", "tool_use"));
		const sub = registerSubagent(m, "agent-abc", { agentType: "Explore", description: "Find tests", toolUseId: "spawn" });
		applyRecord(m, assistant([{ type: "tool_use", id: "g1", name: "Grep", input: { pattern: "foo" } }], 2), "agent-abc");
		expect(sub.parentId).toBe("main");
		expect(sub.name).toBe("Find tests");
		expect(sub.finished).toBe(false);
		expect(m.tools.get("g1")?.agentId).toBe("agent-abc");
		applyRecord(m, user([{ type: "tool_result", tool_use_id: "spawn", content: "report" }], 9));
		registerSubagent(m, "agent-abc", undefined);
		expect(sub.finished).toBe(true);
	});
});
