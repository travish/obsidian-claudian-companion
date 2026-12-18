import { describe, expect, it } from "vitest";
import { applyRecord, newSession, registerSubagent, RECENT_TOOLS, REPORT_CHARS } from "../src/data/transcript";
import { agentDetails } from "../src/data/agentInfo";

const T0 = Date.parse("2026-12-18T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const sec = (s: number) => T0 + s * 1000;

const use = (id: string, name: string, s: number, input: Record<string, unknown> = {}) => ({
	type: "assistant", timestamp: at(s), message: { id: "m" + id, model: "claude-haiku-5-5", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use", usage: { output_tokens: 7 } },
});
const result = (id: string, s: number, content: string, is_error = false) => ({
	type: "user", timestamp: at(s), message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
});

function sessionWithSubagent() {
	const m = newSession("s", "f", "d", { messageChars: 50, resultChars: 20 });
	applyRecord(m, { type: "user", timestamp: at(0), message: { content: "Please investigate the build" } });
	applyRecord(m, use("spawn", "Agent", 1, { subagent_type: "Explore", description: "Find tests", prompt: "## Task\nFind every test file." }));
	registerSubagent(m, "agent-x", { agentType: "Explore", description: "Find tests", toolUseId: "spawn" });
	applyRecord(m, use("g1", "Grep", 2, { pattern: "test" }), "agent-x");
	applyRecord(m, result("g1", 3, "a.test.ts"), "agent-x");
	applyRecord(m, use("g2", "Grep", 4, { pattern: "spec" }), "agent-x");
	applyRecord(m, result("g2", 5, "boom", true), "agent-x");
	applyRecord(m, use("r1", "Read", 6, { file_path: "/a.test.ts" }), "agent-x");
	return m;
}

describe("agentDetails", () => {
	it("shows a running sub-agent's brief, tools, failures and recent calls", () => {
		const m = sessionWithSubagent();
		const d = agentDetails(m, "agent-x", sec(10))!;
		expect(d.running).toBe(true);
		expect(d.brief).toBe("## Task\nFind every test file.");
		expect(d.briefLabel).toBe("Brief");
		expect(d.report).toBeUndefined();
		expect(d.tools).toEqual([{ name: "Grep", count: 2 }, { name: "Read", count: 1 }]);
		expect(d.totalTools).toBe(3);
		expect(d.failedTools).toBe(1);
		expect(d.recent.map((c) => c.id)).toEqual(["r1", "g2", "g1"]);
		expect(d.startedAt).toBe(sec(2));
		expect(d.durationMs).toBe(8000);
		expect(d.agent.outputTokens).toBe(21);
	});

	it("keeps the full report of a finished sub-agent, beyond the tool-result limit", () => {
		const m = sessionWithSubagent();
		const report = "# Findings\n" + "x".repeat(5000);
		applyRecord(m, result("spawn", 20, report));
		registerSubagent(m, "agent-x", undefined);
		const d = agentDetails(m, "agent-x", sec(30))!;
		expect(d.running).toBe(false);
		expect(d.report).toBe(report);
		expect(d.durationMs).toBe(4000); // first to last activity, not to now
		// Ordinary tool results still use the configured limit.
		expect(m.tools.get("g1")!.result).toBe("a.test.ts");
		expect(REPORT_CHARS).toBeGreaterThan(5000);
	});

	it("uses the latest prompt and last message for the lead", () => {
		const m = sessionWithSubagent();
		applyRecord(m, { type: "assistant", timestamp: at(7), message: { id: "say", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } });
		applyRecord(m, { type: "user", timestamp: at(8), message: { content: "Now fix them" } });
		const d = agentDetails(m, "main", sec(9))!;
		expect(d.briefLabel).toBe("Latest prompt");
		expect(d.brief).toBe("Now fix them");
		expect(d.report).toBe("Done.");
		expect(d.tools).toEqual([{ name: "Agent", count: 1 }]);
	});

	it("caps the recent list and counts each call once", () => {
		const m = newSession("s", "f", "d");
		for (let i = 0; i < RECENT_TOOLS + 5; i++) applyRecord(m, use("t" + i, "Bash", i));
		applyRecord(m, use("t0", "Bash", 99)); // duplicate record of an existing call
		const d = agentDetails(m, "main", sec(100))!;
		expect(d.recent).toHaveLength(RECENT_TOOLS);
		expect(d.recent[0].id).toBe(`t${RECENT_TOOLS + 4}`);
		expect(d.totalTools).toBe(RECENT_TOOLS + 5);
	});

	it("returns undefined for an unknown agent", () => {
		expect(agentDetails(newSession("s", "f", "d"), "nope", 0)).toBeUndefined();
	});
});

describe("agentDetails without the spawn call in memory", () => {
	it("falls back to the sub-agent's own transcript for brief and report", () => {
		const m = newSession("s", "f", "d", { messageChars: 10, resultChars: 10 });
		// The parent's spawn call was not read (e.g. before the tail window of a huge transcript).
		registerSubagent(m, "agent-y", { agentType: "web-fetch", description: "Read docs", toolUseId: "missing", finished: true });
		const brief = "Read https://example.com and summarise it in detail.";
		applyRecord(m, { type: "user", timestamp: at(1), message: { content: brief } }, "agent-y");
		applyRecord(m, { type: "assistant", timestamp: at(2), message: { id: "a1", content: [{ type: "text", text: "Working on it" }] } }, "agent-y");
		applyRecord(m, { type: "assistant", timestamp: at(3), message: { id: "a2", content: [{ type: "text", text: "## Summary\nAll done, long report." }] } }, "agent-y");
		const d = agentDetails(m, "agent-y", sec(10))!;
		expect(d.running).toBe(false);
		expect(d.brief).toBe(brief); // not clipped to messageChars
		expect(d.report).toBe("## Summary\nAll done, long report.");
	});

	it("shows no report while the sub-agent is still running", () => {
		const m = newSession("s", "f", "d");
		registerSubagent(m, "agent-z", { toolUseId: "missing" });
		applyRecord(m, { type: "assistant", timestamp: at(1), message: { id: "a1", content: [{ type: "text", text: "Halfway" }] } }, "agent-z");
		expect(agentDetails(m, "agent-z", sec(2))!.report).toBeUndefined();
	});
});

describe("replayed records", () => {
	it("keep a call's result and count a failure once when tool_use and tool_result are replayed", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("b1", "Bash", 1, { command: "npm test" }));
		applyRecord(m, result("b1", 2, "1 failed", true));
		// The same two records again, e.g. after the transcript was re-read from the start.
		applyRecord(m, use("b1", "Bash", 1, { command: "npm test" }));
		applyRecord(m, result("b1", 2, "1 failed", true));
		const call = m.tools.get("b1")!;
		expect(call.end).toBe(sec(2));
		expect(call.result).toBe("1 failed");
		const d = agentDetails(m, "main", sec(3))!;
		expect(d.failedTools).toBe(1);
		expect(d.totalTools).toBe(1);
		expect(d.recent).toHaveLength(1);
		expect(m.events.filter((e) => e.toolId === "b1")).toHaveLength(1);
	});
});

describe("follow-up review fixes", () => {
	it("counts the lead as running while the session is active, so its duration keeps counting", () => {
		const m = sessionWithSubagent(); // lead's last activity at 1s
		expect(agentDetails(m, "main", sec(60), true)!.running).toBe(true);
		expect(agentDetails(m, "main", sec(60), true)!.durationMs).toBe(60_000);
		expect(agentDetails(m, "main", sec(60), false)!.durationMs).toBe(1_000);
	});

	it("still ignores a replayed call after it was evicted from memory", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, use("old", "Bash", 0));
		applyRecord(m, result("old", 1, "boom", true));
		m.tools.delete("old"); // as pushEvent does for old, completed calls
		applyRecord(m, use("old", "Bash", 0));
		applyRecord(m, result("old", 1, "boom", true));
		const d = agentDetails(m, "main", sec(2))!;
		expect(d.totalTools).toBe(1);
		expect(d.failedTools).toBe(1);
	});
});
