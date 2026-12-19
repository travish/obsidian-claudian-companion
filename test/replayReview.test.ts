import { describe, expect, it } from "vitest";
import { applyRecord, MAX_EVENTS, newSession } from "../src/data/transcript";
import { applyPlanEdits } from "../src/data/plan";
import { DEFAULT_CLASSIFY } from "../src/data/state";
import { DEFAULT_TEXT_LIMITS } from "../src/data/types";
import { MAX_SNAPSHOTS, ReplayPlayer, ReplaySource, SNAPSHOT_EVERY, buildTimeline, replayView, stepMarker } from "../src/data/replay";

// Review follow-ups for #49.
const T0 = Date.parse("2026-12-19T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const user = (content: unknown, s: number) => ({ type: "user", timestamp: at(s), message: { role: "user", content } });
const assistant = (content: unknown[], s: number, stop: string | null = "end_turn", id = "m" + s) => ({
	type: "assistant",
	timestamp: at(s),
	message: { id, role: "assistant", content, stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } },
});
const toolUse = (id: string, name: string, input: Record<string, unknown>, s: number) => assistant([{ type: "tool_use", id, name, input }], s, "tool_use", "m-" + id);
const toolResult = (id: string, s: number, isError = false) => user([{ type: "tool_result", tool_use_id: id, content: "ok", is_error: isError }], s);
const say = (text: string, s: number) => assistant([{ type: "text", text }], s);
const src = (main: unknown[], subs: ReplaySource["subs"] = []): ReplaySource => ({ main, subs, bytes: 0 });
const init = { id: "s1", file: "f", projectDir: "d", limits: DEFAULT_TEXT_LIMITS, leadName: "Lead" };
const loops = (main: unknown[]) => buildTimeline(src(main)).markers.filter((m) => m.kind === "loop").length;

describe("repeat markers", () => {
	it("judge the window after the oldest call has left it", () => {
		// A, 28 others, A, A: when the third A arrives the first has left the last 30, so only two remain.
		const main: unknown[] = [];
		let s = 0;
		main.push(toolUse("a0", "Read", { file_path: "a" }, s++));
		for (let i = 0; i < 28; i++) main.push(toolUse("g" + i, "Grep", { pattern: "p" + i }, s++));
		main.push(toolUse("a1", "Read", { file_path: "a" }, s++));
		main.push(toolUse("a2", "Read", { file_path: "a" }, s++));
		expect(loops(main)).toBe(0);
	});

	it("forget calls whose events have left the session's event history", () => {
		const main: unknown[] = [toolUse("a0", "Read", { file_path: "a" }, 0), toolUse("a1", "Read", { file_path: "a" }, 1)];
		for (let i = 0; i < MAX_EVENTS; i++) main.push(say("line " + i, 2 + i));
		main.push(toolUse("a2", "Read", { file_path: "a" }, MAX_EVENTS + 5));
		expect(loops(main)).toBe(0);
		// Without the text in between, the same three calls are a repeat.
		expect(loops([toolUse("a0", "Read", { file_path: "a" }, 0), toolUse("a1", "Read", { file_path: "a" }, 1), toolUse("a2", "Read", { file_path: "a" }, 2)])).toBe(1);
	});
});

describe("records without a timestamp", () => {
	it("are applied at their time on the timeline, without changing the source record", () => {
		const late = { type: "assistant", message: { id: "x", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], stop_reason: "tool_use" } };
		const main = [user("Go", 0), say("Thinking", 10), late];
		const tl = buildTimeline(src(main));
		const m = new ReplayPlayer(tl, init).seek(tl.duration);
		expect(m.tools.get("t1")!.start).toBe(T0 + 10_000);
		expect(m.events.map((e) => e.ts)).toEqual([T0, T0 + 10_000, T0 + 10_000]);
		expect("timestamp" in late).toBe(false);
	});
});

describe("ReplayPlayer snapshots", () => {
	const long = (n: number) => {
		const main: unknown[] = [user("Go", 0)];
		for (let i = 0; i < n; i++) main.push(say("line " + i, i + 1));
		return buildTimeline(src(main));
	};

	it("are spaced so there are never more than MAX_SNAPSHOTS", () => {
		const tl = long(SNAPSHOT_EVERY * MAX_SNAPSHOTS * 2);
		const p = new ReplayPlayer(tl, init);
		p.seek(tl.duration);
		expect(p.snapshotEvery).toBe(Math.ceil(tl.entries.length / MAX_SNAPSHOTS));
		expect(p.snapshotEvery).toBeGreaterThan(SNAPSHOT_EVERY);
		expect((p as unknown as { snapshots: Map<number, unknown> }).snapshots.size).toBeLessThanOrEqual(MAX_SNAPSHOTS + 1);
	});

	it("start from a nearer snapshot when seeking forward", () => {
		const tl = long(3000);
		const p = new ReplayPlayer(tl, init);
		p.seek(tl.duration);
		p.seek(0);
		let applied = 0;
		const apply = (p as unknown as { apply: (e: unknown) => void }).apply.bind(p);
		(p as unknown as { apply: (e: unknown) => void }).apply = (e) => {
			applied++;
			apply(e);
		};
		const target = tl.entries[2510].at;
		expect(p.seek(target).lastSay).toBe("line 2509");
		expect(applied).toBe(11); // from the snapshot at 2500, not 2511 records from the start
	});

	it("give a sub-agent the same finished state at a snapshot as a fresh seek", () => {
		const main: unknown[] = [user("Go", 0), toolUse("a1", "Agent", { description: "Helper" }, 1), toolResult("a1", 3)];
		for (let i = 0; i < SNAPSHOT_EVERY * 2; i++) main.push(say("line " + i, 10 + i));
		const tl = buildTimeline(src(main, [{ agentId: "agent-x", meta: { toolUseId: "a1", description: "Helper" }, records: [user("Brief", 2)] }]));
		const pos = tl.entries[SNAPSHOT_EVERY - 1].at; // exactly SNAPSHOT_EVERY records applied
		const p = new ReplayPlayer(tl, init);
		p.seek(tl.duration);
		expect(p.seek(pos).agents.get("agent-x")!.finished).toBe(true);
		expect(new ReplayPlayer(tl, init).seek(pos).agents.get("agent-x")!.finished).toBe(true);
	});
});

describe("sub-agents without a known spawn call", () => {
	it("use the meta file's finished state at the end of the timeline only", () => {
		const tl = buildTimeline(src([user("Go", 0), say("Waiting", 20)], [{ agentId: "agent-y", meta: { description: "Orphan", finished: true }, records: [user("Brief", 2), say("Done", 5)] }]));
		const p = new ReplayPlayer(tl, init);
		expect(p.seek(tl.entries[2].at).agents.get("agent-y")!.finished).toBe(false);
		expect(p.seek(tl.duration).agents.get("agent-y")!.finished).toBe(true);
		expect(p.seek(tl.entries[2].at).agents.get("agent-y")!.finished).toBe(false);
	});
});

describe("plan edits", () => {
	it("apply to the known plan text as Claude Code would", () => {
		expect(applyPlanEdits("# Draft\n- a", [{ old_string: "Draft", new_string: "Final" }])).toBe("# Final\n- a");
		expect(applyPlanEdits("a a", [{ old_string: "a", new_string: "b", replace_all: true }])).toBe("b b");
		expect(applyPlanEdits("x", [{ old_string: "x", new_string: "y" }, { old_string: "y", new_string: "z" }])).toBe("z");
	});

	it("give up when Claude Code would have rejected the edit", () => {
		expect(applyPlanEdits("a a", [{ old_string: "a", new_string: "b" }])).toBeUndefined(); // not unique
		expect(applyPlanEdits("abc", [{ old_string: "zzz", new_string: "b" }])).toBeUndefined(); // not found
		expect(applyPlanEdits("abc", [])).toBeUndefined();
		expect(applyPlanEdits("abc", "nope")).toBeUndefined();
	});

	it("are used for a MultiEdit of the plan file", () => {
		const FILE = "C:\\Users\\me\\.claude\\plans\\p.md";
		const m = newSession("s1", "f", "d");
		const rec = (name: string, input: Record<string, unknown>, s: number) => toolUse("t" + s, name, { file_path: FILE, ...input }, s);
		applyRecord(m, rec("Write", { content: "# One\n- x" }, 1));
		applyRecord(m, toolResult("t1", 1));
		applyRecord(m, rec("MultiEdit", { edits: [{ old_string: "One", new_string: "Two" }, { old_string: "- x", new_string: "- y" }] }, 2));
		applyRecord(m, toolResult("t2", 2));
		expect(m.plan!.text).toBe("# Two\n- y");
	});

	it("change the plan only once the call succeeds, and only once", () => {
		const FILE = "C:\\Users\\me\\.claude\\plans\\p.md";
		const m = newSession("s1", "f", "d");
		const rec = (id: string, name: string, input: Record<string, unknown>, s: number) => toolUse(id, name, { file_path: FILE, ...input }, s);
		applyRecord(m, rec("w", "Write", { content: "# One" }, 1));
		expect(m.plan!.text).toBeUndefined(); // not written yet
		applyRecord(m, toolResult("w", 1));
		applyRecord(m, rec("e1", "Edit", { old_string: "One", new_string: "Two" }, 2));
		applyRecord(m, toolResult("e1", 2, true)); // failed: the file is unchanged
		expect(m.plan!.text).toBe("# One");
		applyRecord(m, rec("w2", "Write", { content: "# Bad" }, 3));
		applyRecord(m, toolResult("w2", 3, true));
		expect(m.plan!.text).toBe("# One");
		applyRecord(m, rec("e2", "Edit", { old_string: "One", new_string: "One One" }, 4));
		applyRecord(m, toolResult("e2", 4));
		applyRecord(m, toolResult("e2", 4)); // the transcript re-read: not applied again
		expect(m.plan!.text).toBe("# One One");
	});

	it("take a result without a timestamp at its call's time", () => {
		const FILE = "C:\\Users\\me\\.claude\\plans\\p.md";
		const m = newSession("s1", "f", "d");
		applyRecord(m, toolUse("w", "Write", { file_path: FILE, content: "# One" }, 5));
		applyRecord(m, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "w", content: "ok" }] } });
		expect(m.plan!.text).toBe("# One");
	});

	it("can empty the plan", () => {
		const FILE = "C:\\Users\\me\\.claude\\plans\\p.md";
		const m = newSession("s1", "f", "d");
		applyRecord(m, toolUse("w", "Write", { file_path: FILE, content: "# One" }, 1));
		applyRecord(m, toolResult("w", 1));
		applyRecord(m, toolUse("e", "Edit", { file_path: FILE, old_string: "# One", new_string: "" }, 2));
		applyRecord(m, toolResult("e", 2));
		expect(m.plan!.text).toBe("");
	});
});

describe("the replay clock", () => {
	it("runs through a shortened pause, so a call waiting through it is seen waiting", () => {
		// A Read with no result for 30 s (shortened to 5 s): halfway through, 15 s have passed.
		const tl = buildTimeline(src([user("Go", 0), toolUse("r", "Read", { file_path: "a" }, 1), toolResult("r", 31), say("Done", 32)]));
		const p = new ReplayPlayer(tl, init);
		const call = tl.entries[1].at;
		expect(p.clockAt(call + 2500)).toBe(T0 + 16_000);
		expect(replayView(p, call + 2500, DEFAULT_CLASSIFY).state).toBe("needs-you");
	});
});

describe("stepping through markers", () => {
	const ms = [{ at: 100 }, { at: 500 }, { at: 500 }, { at: 500 }, { at: 900 }];
	it("visits markers at the same position one by one", () => {
		let i = stepMarker(ms, 0, undefined, 1);
		const seen = [i];
		while ((i = stepMarker(ms, ms[i].at, i, 1)) >= 0) seen.push(i);
		expect(seen).toEqual([0, 1, 2, 3, 4]);
		const back = [];
		i = stepMarker(ms, 1000, undefined, -1);
		back.push(i);
		while ((i = stepMarker(ms, ms[i].at, i, -1)) >= 0) back.push(i);
		expect(back).toEqual([4, 3, 2, 1, 0]);
	});

	it("starts again from the position once playback or the scrubber has moved on", () => {
		expect(stepMarker(ms, 600, 2, -1)).toBe(3); // index 2 is stale: the last marker before 600
		expect(stepMarker(ms, 500, 2, 1)).toBe(3);
		expect(stepMarker(ms, 500, undefined, 1)).toBe(4); // no index: the next position
		expect(stepMarker(ms, 950, undefined, 1)).toBe(-1);
	});

	it("start from a marker at position 0", () => {
		const atStart = [{ at: 0 }, { at: 0 }, { at: 300 }];
		expect(stepMarker(atStart, 0, undefined, 1)).toBe(0);
		expect(stepMarker(atStart, 0, 0, 1)).toBe(1);
		expect(stepMarker(atStart, 0, 1, -1)).toBe(0);
		// Every record at one position: the markers can still be stepped through.
		const one = [{ at: 0 }, { at: 0 }];
		expect([stepMarker(one, 0, undefined, 1), stepMarker(one, 0, 0, 1), stepMarker(one, 0, 1, 1)]).toEqual([0, 1, -1]);
	});
});
