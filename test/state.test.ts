import { describe, expect, it } from "vitest";
import { applyRecord, newSession } from "../src/data/transcript";
import { classify, indicators } from "../src/data/state";

const T0 = Date.parse("2026-12-16T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const sec = (s: number) => T0 + s * 1000;

function session() {
	const m = newSession("s", "f", "d");
	applyRecord(m, { type: "user", timestamp: at(0), message: { content: "go" } });
	return m;
}
function toolUse(m: ReturnType<typeof session>, id: string, name: string, s: number, input: Record<string, unknown> = {}) {
	applyRecord(m, { type: "assistant", timestamp: at(s), message: { id: "m" + id, content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" } });
}
function result(m: ReturnType<typeof session>, id: string, s: number, isError = false) {
	applyRecord(m, { type: "user", timestamp: at(s), message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error: isError }] } });
}
function say(m: ReturnType<typeof session>, text: string, s: number) {
	applyRecord(m, { type: "assistant", timestamp: at(s), message: { id: "say" + s, content: [{ type: "text", text }], stop_reason: "end_turn" } });
}

describe("classify", () => {
	it("is working while a slow tool runs", () => {
		const m = session();
		toolUse(m, "b", "Bash", 1);
		expect(classify(m, sec(90))).toBe("working");
	});
	it("needs you when a fast tool has had no result for a while (permission prompt)", () => {
		const m = session();
		toolUse(m, "e", "Edit", 1);
		expect(classify(m, sec(3))).toBe("working");
		expect(classify(m, sec(30))).toBe("needs-you");
	});
	it("needs you on AskUserQuestion", () => {
		const m = session();
		toolUse(m, "q", "AskUserQuestion", 1);
		expect(classify(m, sec(2))).toBe("needs-you");
	});
	it("is your turn after the turn ends, then idle, then done", () => {
		const m = session();
		toolUse(m, "r", "Read", 1);
		result(m, "r", 2);
		say(m, "All set.", 3);
		expect(classify(m, sec(10))).toBe("waiting");
		expect(classify(m, sec(4 * 60))).toBe("idle");
		expect(classify(m, sec(2 * 3600))).toBe("done");
	});
	it("needs you when the turn ends with a question", () => {
		const m = session();
		say(m, "Should I also update the tests?", 3);
		expect(classify(m, sec(10))).toBe("needs-you");
	});
	it("trusts a live status file", () => {
		const m = session();
		say(m, "ok", 3);
		expect(classify(m, sec(10), { sessionId: "s", status: "busy" })).toBe("working");
	});
});

describe("indicators", () => {
	it("flags long tools, failures and loops", () => {
		const m = session();
		for (let i = 0; i < 3; i++) {
			toolUse(m, "g" + i, "Grep", 1 + i * 2, { pattern: "x" });
			result(m, "g" + i, 2 + i * 2, i === 0);
		}
		toolUse(m, "b", "Bash", 10);
		const ind = indicators(m, sec(100));
		expect(ind.looping).toBe(true);
		expect(ind.failures).toBe(1);
		expect(ind.longTool?.id).toBe("b");
	});
});

describe("classifyWithReason", () => {
	it("explains why a session needs you", async () => {
		const { classifyWithReason } = await import("../src/data/state");
		const m = session();
		toolUse(m, "p", "ExitPlanMode", 1);
		expect(classifyWithReason(m, sec(2))).toEqual({ state: "needs-you", reason: "Wants you to approve a plan" });
		const m2 = session();
		toolUse(m2, "e", "Edit", 1);
		expect(classifyWithReason(m2, sec(30)).reason).toBe("Probably waiting for permission to use Edit");
		const m3 = session();
		say(m3, "Ok?", 1);
		expect(classifyWithReason(m3, sec(5)).reason).toBe("Ended its turn with a question");
		expect(classifyWithReason(m3, sec(5)).state).toBe("needs-you");
	});
});
