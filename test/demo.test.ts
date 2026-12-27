import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { DEMO_LOOP_MS, DEMO_SESSION_ID, DEMO_TITLE, DemoSession, demoScript } from "../src/data/demo";
import { classifyWithReason, indicators } from "../src/data/state";
import { DEFAULT_TEXT_LIMITS, MAIN_AGENT } from "../src/data/types";
import { ReplayPlayer, buildTimeline, loadSessionSource } from "../src/data/replay";
import { SessionStore } from "../src/data/store";

const T0 = Date.parse("2027-03-14T09:00:00Z");
const at = (sec: number) => T0 + sec * 1000;

function playTo(sec: number): DemoSession {
	const d = new DemoSession(DEFAULT_TEXT_LIMITS, "Lead");
	d.tick(T0);
	d.tick(at(sec));
	return d;
}

describe("demo session", () => {
	it("keeps its records in time order, within one loop", () => {
		const steps = demoScript();
		for (let i = 1; i < steps.length; i++) expect(steps[i].at).toBeGreaterThanOrEqual(steps[i - 1].at);
		expect(steps[steps.length - 1].at).toBeLessThan(DEMO_LOOP_MS);
	});

	it("starts with the prompt, working", () => {
		const d = playTo(2);
		const m = d.model;
		expect(m.id).toBe(DEMO_SESSION_ID);
		expect(m.title).toBe(DEMO_TITLE);
		expect(m.firstPrompt).toMatch(/seed catalog/);
		expect(m.entrypoint).toBe("sdk-ts");
		expect(classifyWithReason(m, at(2)).state).toBe("working");
	});

	it("runs a sub-agent that reports back", () => {
		const during = playTo(12).model;
		const sub = [...during.agents.values()].find((a) => !a.isMain);
		expect(sub).toMatchObject({ name: "Find date formatting", type: "Explore", parentId: MAIN_AGENT, finished: false });
		const after = playTo(21).model;
		expect([...after.agents.values()].find((a) => !a.isMain)?.finished).toBe(true);
		expect(after.tools.get("toolu_demo_spawn")?.result).toMatch(/sowingDate/);
	});

	it("uses Read, Edit, Bash and TodoWrite, and a test run fails", () => {
		const m = playTo(42).model;
		const names = new Set([...m.tools.values()].map((c) => c.name));
		for (const n of ["Read", "Edit", "Bash", "TodoWrite", "Grep", "Agent"]) expect(names).toContain(n);
		const failed = m.tools.get("toolu_demo_test1");
		expect(failed?.isError).toBe(true);
		expect(failed?.tests).toMatchObject({ runner: "vitest", failed: 1, passed: 23 });
		expect(indicators(m, at(42)).failures).toBe(1);
	});

	it("needs you while its question waits, then goes on", () => {
		const asking = playTo(50).model;
		expect(classifyWithReason(asking, at(50))).toEqual({ state: "needs-you", reason: "Has a question for you" });
		const answered = playTo(66).model;
		expect(classifyWithReason(answered, at(66)).state).toBe("working");
	});

	it("ends its turn with the tests passing, then waits for you", () => {
		const m = playTo(90).model;
		expect(m.tools.get("toolu_demo_test2")?.tests).toMatchObject({ failed: 0, passed: 24 });
		expect(m.lastStopReason).toBe("end_turn");
		expect(classifyWithReason(m, at(90)).state).toBe("waiting");
	});

	it("starts over once a loop is done", () => {
		const d = playTo(90);
		const first = d.model;
		expect(d.tick(at(DEMO_LOOP_MS / 1000))).toBe(true);
		expect(d.model).not.toBe(first);
		expect(d.model.tools.size).toBe(0);
		expect(d.model.firstPrompt).toMatch(/seed catalog/);
		expect(d.tick(at(DEMO_LOOP_MS / 1000 + 50))).toBe(true);
		expect(classifyWithReason(d.model, at(DEMO_LOOP_MS / 1000 + 50)).state).toBe("needs-you");
	});

	it("replays what it has played so far", async () => {
		const m = playTo(50).model;
		const timeline = buildTimeline(await loadSessionSource(m));
		const replayed = new ReplayPlayer(timeline, { id: m.id, file: m.file, projectDir: m.projectDir, limits: DEFAULT_TEXT_LIMITS, leadName: "Lead" }).seek(timeline.duration);
		expect([...replayed.tools.keys()].sort()).toEqual([...m.tools.keys()].sort());
		expect([...replayed.agents.keys()].sort()).toEqual([...m.agents.keys()].sort());
		expect(timeline.markers.some((k) => k.kind === "spawn")).toBe(true);
		expect(timeline.markers.some((k) => k.kind === "error")).toBe(true);
	});
});

describe("SessionStore in demo mode", () => {
	let root: string | undefined;
	afterEach(() => {
		vi.unstubAllGlobals();
		if (root) rmSync(root, { recursive: true, force: true });
		root = undefined;
	});

	it("shows the demo session alone, and real sessions again once it's off", async () => {
		// setOptions restarts the poll timer.
		vi.stubGlobal("window", globalThis);
		root = mkdtempSync(join(tmpdir(), "cc-demo-"));
		const proj = join(root, "projects", "C--vault");
		mkdirSync(proj, { recursive: true });
		writeFileSync(join(proj, "real.jsonl"), JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: "hi" } }) + "\n");
		const opts = {
			claudeDir: root, vaultPath: "C:\\vault", allProjects: false, pollMs: 60_000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
			limits: DEFAULT_TEXT_LIMITS, demo: true,
		};
		const store = new SessionStore(opts);
		await store.poll();
		expect(store.demoMode).toBe(true);
		expect(store.sessions().map((v) => v.model.id)).toEqual([DEMO_SESSION_ID]);

		let changes = 0;
		store.on("changed", () => changes++);
		store.setOptions({ ...opts, demo: false });
		store.stop();
		// The demo goes at once, not when the real sessions have been read.
		expect(changes).toBe(1);
		expect(store.sessions()).toEqual([]);
		expect(store.loading).toBe(true);
		// setOptions started a poll: wait for it.
		for (let i = 0; i < 100 && store.sessions()[0]?.model.id !== "real"; i++) await new Promise((r) => setTimeout(r, 10));
		expect(store.sessions().map((v) => v.model.id)).toEqual(["real"]);
		expect(store.loading).toBe(false);
	});

	it("drops what a poll begun before the switch read", async () => {
		vi.stubGlobal("window", globalThis);
		root = mkdtempSync(join(tmpdir(), "cc-demo-"));
		const proj = join(root, "projects", "C--vault");
		mkdirSync(proj, { recursive: true });
		writeFileSync(join(proj, "real.jsonl"), JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: "hi" } }) + "\n");
		const opts = {
			claudeDir: root, vaultPath: "C:\\vault", allProjects: false, pollMs: 60_000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
			limits: DEFAULT_TEXT_LIMITS,
		};
		const store = new SessionStore(opts);
		const ids: string[][] = [];
		store.on("changed", () => ids.push(store.sessions().map((v) => v.model.id)));
		// A real poll under way when demo mode is turned on.
		const first = store.poll();
		store.setOptions({ ...opts, demo: true });
		store.stop();
		await first;
		for (let i = 0; i < 100 && !store.sessions().length; i++) await new Promise((r) => setTimeout(r, 10));
		// Cleared at the switch, then the demo: the real session never comes back.
		expect(ids).toEqual([[], [DEMO_SESSION_ID]]);
		expect(store.loading).toBe(false);
	});
});
