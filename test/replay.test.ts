import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { applyRecord, newSession } from "../src/data/transcript";
import { DEFAULT_CLASSIFY } from "../src/data/state";
import { DEFAULT_TEXT_LIMITS } from "../src/data/types";
import {
	GAP_CAP_MS,
	HistorySet,
	ReplayPlayer,
	ReplaySource,
	ReplayTooLarge,
	SNAPSHOT_EVERY,
	buildTimeline,
	loadReplaySource,
	parseJsonl,
	replayView,
} from "../src/data/replay";

const T0 = Date.parse("2026-12-19T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

const user = (content: unknown, s: number, extra: Record<string, unknown> = {}) => ({ type: "user", timestamp: at(s), message: { role: "user", content }, ...extra });
const assistant = (content: unknown[], s: number, stop: string | null = "end_turn", id = "m" + s) => ({
	type: "assistant",
	timestamp: at(s),
	message: { id, role: "assistant", model: "claude-opus-5-5", content, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 5 } },
});
const toolUse = (id: string, name: string, input: Record<string, unknown>, s: number) => assistant([{ type: "tool_use", id, name, input }], s, "tool_use", "m-" + id);
const toolResult = (id: string, s: number, isError = false, text = "ok") => user([{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }], s);
const say = (text: string, s: number) => assistant([{ type: "text", text }], s);

const init = { id: "s1", file: "f", projectDir: "d", limits: DEFAULT_TEXT_LIMITS, leadName: "Lead" };
const src = (main: unknown[], subs: ReplaySource["subs"] = []): ReplaySource => ({ main, subs, bytes: 0 });

/** A session built the way the live reader builds it, for comparison. */
function liveModel(main: unknown[]) {
	const m = newSession("s1", "f", "d");
	for (const r of main) applyRecord(m, r as Record<string, unknown>);
	return m;
}

describe("buildTimeline", () => {
	it("orders records by time, main transcript first on ties, and shortens idle gaps", () => {
		const tl = buildTimeline(
			src(
				[user("Start", 0), toolUse("a1", "Agent", { description: "Look around" }, 2), say("Back after lunch", 3600)],
				[{ agentId: "x", records: [user("Brief", 2), say("Found it", 5)] }],
			),
		);
		expect(tl.entries.map((e) => [e.agentId, e.t - T0])).toEqual([
			["main", 0],
			["main", 2000],
			["x", 2000],
			["x", 5000],
			["main", 3_600_000],
		]);
		expect(tl.entries.map((e) => e.at)).toEqual([0, 2000, 2000, 5000, 5000 + GAP_CAP_MS]);
		expect(tl.duration).toBe(5000 + GAP_CAP_MS);
		expect(tl.start).toBe(T0);
		expect(tl.end).toBe(T0 + 3_600_000);
	});

	it("gives records without a timestamp the time of their neighbours", () => {
		const tl = buildTimeline(src([{ type: "ai-title", aiTitle: "Early" }, user("Go", 10), { type: "custom-title", customTitle: "Renamed" }, say("Done", 20)]));
		expect(tl.entries.map((e) => e.t - T0)).toEqual([10_000, 10_000, 10_000, 20_000]);
	});

	it("marks prompts, spawns, failures and the start of repeated calls", () => {
		const main = [
			user("Fix the tests", 0),
			user("<command-name>/clear</command-name>", 1), // injected: not a prompt
			toolUse("a1", "Agent", { description: "Investigate failures", subagent_type: "Explore" }, 2),
			toolUse("b1", "Bash", { command: "npm test" }, 3),
			toolResult("b1", 4, true),
			toolResult("b1", 5, true), // a repeated result counts once
			toolUse("b2", "Bash", { command: "npm test" }, 6),
			toolUse("b3", "Bash", { command: "npm test" }, 7), // third: repeating starts
			toolUse("b4", "Bash", { command: "npm test" }, 8), // still repeating: no new marker
		];
		const tl = buildTimeline(src(main));
		expect(tl.markers.map((m) => [m.kind, m.label, m.t - T0])).toEqual([
			["prompt", "You: Fix the tests", 0],
			["spawn", "Started Investigate failures", 2000],
			["error", "Bash failed", 4000],
			["loop", "Repeating Bash", 7000],
		]);
	});

	it("marks repeats again after they have left the window, and ignores to-do updates", () => {
		const main: unknown[] = [];
		let s = 0;
		const call = (name: string, input: Record<string, unknown>) => main.push(toolUse("t" + s, name, input, s++));
		for (let i = 0; i < 3; i++) call("Read", { file_path: "a" });
		for (let i = 0; i < 30; i++) call("Grep", { pattern: "p" + i });
		for (let i = 0; i < 3; i++) call("Read", { file_path: "a" });
		for (let i = 0; i < 5; i++) call("TodoWrite", { todos: [] });
		expect(buildTimeline(src(main)).markers.filter((m) => m.kind === "loop").map((m) => m.t - T0)).toEqual([2000, 35_000]);
	});

	it("doesn't mark older-style sub-agent records in the main transcript", () => {
		const tl = buildTimeline(src([user("Side prompt", 0, { isSidechain: true }), user("Real prompt", 1)]));
		expect(tl.markers.map((m) => m.label)).toEqual(["You: Real prompt"]);
	});
});

describe("ReplayPlayer", () => {
	const session = () => [
		user("Fix the build", 0),
		toolUse("b1", "Bash", { command: "npm run build" }, 1),
		toolResult("b1", 4, true, "error TS2322"),
		say("Fixed the type error.", 6),
	];

	it("rebuilds the session at a position, matching the live reader at the end", () => {
		const main = session();
		const p = new ReplayPlayer(buildTimeline(src(main)), init);
		const mid = p.seek(1000);
		expect(mid.tools.get("b1")?.end).toBeUndefined();
		expect(mid.events.map((e) => e.kind)).toEqual(["prompt", "tool"]);
		const end = p.seek(p.timeline.duration);
		const live = liveModel(main);
		expect(end.events.map((e) => [e.kind, e.ts])).toEqual(live.events.map((e) => [e.kind, e.ts]));
		expect(end.tools.get("b1")?.isError).toBe(true);
		expect(end.lastSay).toBe(live.lastSay);
		expect(end.agents.get("main")?.name).toBe("Lead");
	});

	it("goes back in time, and a later seek forward gives the same result as before", () => {
		const p = new ReplayPlayer(buildTimeline(src(session())), init);
		const endEvents = p.seek(10_000).events.length;
		const back = p.seek(1500);
		expect(back.events.length).toBe(2);
		expect(back.tools.get("b1")?.end).toBeUndefined();
		expect(p.seek(10_000).events.length).toBe(endEvents);
	});

	it("restores from snapshots without changing them", () => {
		const main: unknown[] = [user("Go", 0)];
		for (let i = 0; i < 1200; i++) main.push(say("line " + i, i + 1));
		const tl = buildTimeline(src(main));
		const p = new ReplayPlayer(tl, init);
		const full = p.seek(tl.duration);
		expect(p.applied).toBe(1201);
		const lastSay = full.lastSay;
		// Back past two snapshots, forward again, then back once more: each time from an untouched snapshot.
		const pos = tl.entries[SNAPSHOT_EVERY + 10].at;
		expect(p.seek(pos).lastSay).toBe("line " + (SNAPSHOT_EVERY + 9));
		expect(p.seek(tl.duration).lastSay).toBe(lastSay);
		expect(p.seek(pos).lastSay).toBe("line " + (SNAPSHOT_EVERY + 9));
		expect(p.seek(tl.entries[5].at).lastSay).toBe("line 4");
		const fresh = new ReplayPlayer(tl, init).seek(pos);
		expect(p.seek(pos).events.map((e) => e.text)).toEqual(fresh.events.map((e) => e.text));
	});

	it("adds a sub-agent when it first appears, and finishes it when its spawn call returns", () => {
		const tl = buildTimeline(
			src(
				[user("Go", 0), toolUse("a1", "Agent", { description: "Explore", subagent_type: "Explore" }, 1), toolResult("a1", 10, false, "Report")],
				[{ agentId: "x", meta: { agentType: "Explore", description: "Explore the repo", toolUseId: "a1", finished: true }, records: [user("Brief", 2), say("Looking", 5)] }],
			),
		);
		const p = new ReplayPlayer(tl, init);
		expect(p.seek(1000).agents.has("x")).toBe(false);
		const during = p.seek(5000);
		const x = during.agents.get("x")!;
		expect(x.name).toBe("Explore the repo");
		expect(x.parentId).toBe("main");
		expect(x.finished).toBe(false); // the meta file says finished, but not yet at this point
		expect(p.seek(tl.duration).agents.get("x")!.finished).toBe(true);
	});

	it("gives the clock time at a position, running through a shortened pause up to the next record", () => {
		const tl = buildTimeline(src([user("Go", 0), say("Later", 3600)]));
		const p = new ReplayPlayer(tl, init);
		expect(p.clockAt(0)).toBe(T0);
		expect(p.clockAt(GAP_CAP_MS / 2)).toBe(T0 + 1_800_000);
		expect(p.clockAt(GAP_CAP_MS)).toBe(T0 + 3_600_000);
		expect(p.clockAt(GAP_CAP_MS + 2000)).toBe(T0 + 3_602_000); // after the last record, normal speed
		expect(p.clockAt(-1)).toBe(T0);
	});

	it("judges the session's state at that moment", () => {
		const p = new ReplayPlayer(buildTimeline(src(session())), init);
		expect(replayView(p, 1000, DEFAULT_CLASSIFY).state).toBe("working");
		expect(replayView(p, p.timeline.duration, DEFAULT_CLASSIFY).state).toBe("waiting");
	});
});

describe("HistorySet", () => {
	it("copies share the history and see only the ids added before them", () => {
		const a = new HistorySet().add("x").add("y");
		const b = a.fork();
		a.add("z");
		expect([a.has("z"), b.has("z"), b.has("y"), b.size, a.size]).toEqual([true, false, true, 2, 3]);
		// Replaying the same steps from the copy follows the history.
		b.add("z");
		expect([...b]).toEqual(["x", "y", "z"]);
	});

	it("keeps a set of its own when a copy adds a different id", () => {
		const a = new HistorySet().add("x").add("y");
		const b = a.fork();
		a.add("z");
		b.add("w");
		expect([b.has("w"), b.has("z"), a.has("w"), b.size]).toEqual([true, false, false, 3]);
		expect([...b]).toEqual(["x", "y", "w"]);
		b.add("x");
		expect(b.size).toBe(3);
	});
});

describe("ReplayPlayer snapshots", () => {
	/** `n` tool calls, each with its own message and tool id. */
	function calls(n: number) {
		const main: unknown[] = [user("Go", 0)];
		for (let i = 1; i <= n; i++) main.push(toolUse("t" + i, "Bash", { command: "ls " + i }, i), toolResult("t" + i, i + 0.5));
		return main;
	}

	it("share their message and tool ids instead of copying them", () => {
		const main = calls(SNAPSHOT_EVERY * 2);
		const p = new ReplayPlayer(buildTimeline(src(main)), init);
		p.seek(p.timeline.duration);
		const snaps = [...(p as unknown as { snapshots: Map<number, { seenToolIds: unknown; countedMessages: unknown }> }).snapshots.values()];
		expect(snaps.length).toBeGreaterThan(2);
		for (const s of snaps) {
			expect(s.seenToolIds).toBeInstanceOf(HistorySet);
			expect(s.countedMessages).toBeInstanceOf(HistorySet);
		}
		const live = liveModel(main);
		expect(p.model.seenToolIds.size).toBe(live.seenToolIds.size);
		expect(p.model.countedMessages.size).toBe(live.countedMessages.size);
	});

	it("rebuilds the same session after seeking back and forth", () => {
		const main = calls(SNAPSHOT_EVERY * 2);
		const p = new ReplayPlayer(buildTimeline(src(main)), init);
		const end = p.timeline.duration;
		const first = p.seek(end);
		const firstTokens = JSON.stringify([...first.agents.values()].map((a) => [a.outputTokens, a.contextTokens]));
		p.seek(end / 3);
		p.seek(end / 4);
		const again = p.seek(end);
		expect(JSON.stringify([...again.agents.values()].map((a) => [a.outputTokens, a.contextTokens]))).toBe(firstTokens);
		expect(again.seenToolIds.size).toBe(SNAPSHOT_EVERY * 2);
		expect([...again.tools.values()].length).toBe([...first.tools.values()].length);
	});
});

describe("loadReplaySource", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "occ-replay-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const lines = (recs: unknown[]) => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

	it("reads the main transcript and sub-agent transcripts with their meta", async () => {
		const file = join(dir, "s1.jsonl");
		writeFileSync(file, lines([user("Go", 0), say("Hi", 1)]) + "not json\n");
		const subs = join(dir, "s1", "subagents");
		mkdirSync(subs, { recursive: true });
		writeFileSync(join(subs, "agent-b.jsonl"), lines([user("Brief B", 2)]));
		writeFileSync(join(subs, "agent-a.jsonl"), lines([user("Brief A", 2)]));
		writeFileSync(join(subs, "agent-a.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "a1" }));
		writeFileSync(join(subs, "notes.txt"), "ignored");
		const s = await loadReplaySource(file, dir, "s1");
		expect(s.main).toHaveLength(2);
		expect(s.subs.map((x) => [x.agentId, x.records.length, x.meta?.agentType])).toEqual([
			["agent-a", 1, "Explore"], // the same ids the live reader uses
			["agent-b", 1, undefined],
		]);
		expect(s.bytes).toBeGreaterThan(0);
	});

	it("refuses sessions over the size limit", async () => {
		const file = join(dir, "s1.jsonl");
		writeFileSync(file, lines([user("x".repeat(2000), 0)]));
		await expect(loadReplaySource(file, dir, "s1", 1000)).rejects.toBeInstanceOf(ReplayTooLarge);
	});

	it("reads a missing transcript as empty", async () => {
		expect(await loadReplaySource(join(dir, "gone.jsonl"), dir, "gone")).toEqual({ main: [], subs: [], bytes: 0 });
	});
});

describe("parseJsonl", () => {
	it("skips blank and corrupt lines, including CRLF endings", () => {
		expect(parseJsonl('{"a":1}\r\n\r\nnope\n{"b":2}')).toEqual([{ a: 1 }, { b: 2 }]);
	});
});
