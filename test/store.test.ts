import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fsp, appendFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { SessionStore } from "../src/data/store";
import { JsonlTail } from "../src/data/transcript";

const eacces = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "cc-store-"));
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

const rec = (o: Record<string, unknown>) => JSON.stringify({ timestamp: new Date().toISOString(), ...o }) + "\n";

describe("SessionStore", () => {
	it("retries a sub-agent's metadata after a failed read, even if its transcript is unchanged", async () => {
		const vault = "C:\\vault";
		const proj = join(root, "projects", "C--vault");
		const subs = join(proj, "s1", "subagents");
		mkdirSync(subs, { recursive: true });
		writeFileSync(join(proj, "s1.jsonl"), rec({ type: "user", message: { content: "hi" } }));
		writeFileSync(join(subs, "agent-a.jsonl"), rec({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "working" }] } }));
		writeFileSync(join(subs, "agent-a.meta.json"), JSON.stringify({ agentType: "Explore", description: "Find tests" }));

		const store = new SessionStore({
			claudeDir: root, vaultPath: vault, allProjects: false, pollMs: 1000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
			limits: { messageChars: 2000, resultChars: 6000 },
		});
		let failures = 0;
		store.on("poll-failed", () => failures++);

		const realRead = fsp.readFile.bind(fsp);
		const spy = vi.spyOn(fsp, "readFile").mockImplementation(((p: string, ...a: unknown[]) =>
			String(p).endsWith(".meta.json") ? Promise.reject(eacces()) : (realRead as any)(p, ...a)) as any);
		await store.poll();
		expect(failures).toBe(1);
		expect(store.lastError).toContain("EACCES");

		spy.mockRestore();
		await store.poll();
		expect(store.lastError).toBeUndefined();
		const agent = store.get("s1")?.model.agents.get("agent-a");
		expect(agent?.name).toBe("Find tests");
		expect(agent?.type).toBe("Explore");
	});
});

describe("SessionStore after a failed poll", () => {
	it("derives state from the same data it shows, not from the previous poll", async () => {
		const proj = join(root, "projects", "C--vault");
		const subs = join(proj, "s1", "subagents");
		mkdirSync(subs, { recursive: true });
		const main = join(proj, "s1.jsonl");
		writeFileSync(main, rec({ type: "user", message: { content: "go" } }) +
			rec({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "q", name: "AskUserQuestion", input: {} }], stop_reason: "tool_use" } }));
		writeFileSync(join(subs, "agent-a.jsonl"), rec({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "hi" }] } }));
		writeFileSync(join(subs, "agent-a.meta.json"), "{}");

		const store = new SessionStore({
			claudeDir: root, vaultPath: "C:\\vault", allProjects: false, pollMs: 1000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
			limits: { messageChars: 2000, resultChars: 6000 },
		});
		await store.poll();
		expect(store.get("s1")?.state).toBe("needs-you");

		// The question is answered (main transcript), then reading the sub-agent's metadata fails.
		appendFileSync(main, rec({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q", content: "yes" }] } }));
		appendFileSync(join(subs, "agent-a.jsonl"), rec({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "more" }] } }));
		const realRead = fsp.readFile.bind(fsp);
		vi.spyOn(fsp, "readFile").mockImplementation(((p: string, ...a: unknown[]) =>
			String(p).endsWith(".meta.json") ? Promise.reject(eacces()) : (realRead as any)(p, ...a)) as any);
		await store.poll();

		const v = store.get("s1")!;
		expect(store.lastError).toContain("EACCES");
		expect(v.model.tools.get("q")?.end).toBeDefined();
		// Not the stale needs-you state and reason from before the answer.
		expect(v.state).not.toBe("needs-you");
		expect(v.reason).toBeUndefined();
	});
});

describe("SessionStore failed-poll consistency", () => {
	const opts = () => ({
		claudeDir: root, vaultPath: "C:\\vault", allProjects: false, pollMs: 1000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
		limits: { messageChars: 2000, resultChars: 6000 },
	});
	/** Make readdir fail for paths matching `test`. */
	const denyReaddir = (test: (p: string) => boolean) => {
		const real = fsp.readdir.bind(fsp);
		vi.spyOn(fsp, "readdir").mockImplementation(((p: string, ...a: unknown[]) =>
			test(String(p)) ? Promise.reject(eacces()) : (real as any)(p, ...a)) as any);
	};

	it("marks a sub-agent finished when its Agent call completes, even if a later read fails", async () => {
		const proj = join(root, "projects", "C--vault");
		const subs = join(proj, "s1", "subagents");
		mkdirSync(subs, { recursive: true });
		const main = join(proj, "s1.jsonl");
		writeFileSync(main, rec({ type: "user", message: { content: "go" } }) +
			rec({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "spawn", name: "Agent", input: {} }], stop_reason: "tool_use" } }));
		writeFileSync(join(subs, "agent-a.jsonl"), rec({ type: "assistant", message: { id: "m", content: [{ type: "text", text: "hi" }] } }));
		writeFileSync(join(subs, "agent-a.meta.json"), JSON.stringify({ toolUseId: "spawn" }));

		const store = new SessionStore(opts());
		await store.poll();
		expect(store.get("s1")?.model.agents.get("agent-a")?.finished).toBe(false);

		appendFileSync(main, rec({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "spawn", content: "report" }] } }));
		denyReaddir((p) => p.endsWith("subagents"));
		await store.poll();
		expect(store.lastError).toContain("EACCES");
		expect(store.get("s1")?.model.agents.get("agent-a")?.finished).toBe(true);
	});

	it("keeps known live statuses when the status folder can't be read", async () => {
		const proj = join(root, "projects", "C--vault");
		mkdirSync(proj, { recursive: true });
		mkdirSync(join(root, "sessions"));
		writeFileSync(join(proj, "s1.jsonl"), rec({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" } }));
		writeFileSync(join(root, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "s1", status: "waiting" }));

		const store = new SessionStore(opts());
		await store.poll();
		expect(store.get("s1")?.state).toBe("needs-you");

		denyReaddir((p) => p.endsWith("sessions"));
		await store.poll();
		expect(store.lastError).toContain("EACCES");
		expect(store.get("s1")?.state).toBe("needs-you");
		expect(store.get("s1")?.live?.status).toBe("waiting");
	});
});

describe("SessionStore when settings change during a poll", () => {
	it("never publishes only some of the sessions", async () => {
		vi.stubGlobal("window", globalThis);
		const dir = mkdtempSync(join(tmpdir(), "cc-rescope-"));
		try {
			const proj = join(dir, "projects", "C--vault");
			mkdirSync(proj, { recursive: true });
			const line = JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: "hi" } }) + "\n";
			for (const id of ["a", "b"]) writeFileSync(join(proj, `${id}.jsonl`), line);
			const opts = {
				claudeDir: dir, vaultPath: "C:\\vault", allProjects: false, pollMs: 60_000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
				limits: { messageChars: 2000, resultChars: 4000 },
			};
			const store = new SessionStore(opts);
			const published: string[] = [];
			store.on("changed", () => published.push(store.sessions().map((v) => v.model.id).sort().join()));
			// The text limits change once the first session has been read.
			const inner = store as unknown as { readSession(...a: unknown[]): Promise<boolean> };
			const read = inner.readSession.bind(store);
			let calls = 0;
			inner.readSession = async (...a) => {
				const changed = await read(...a);
				if (++calls === 1) {
					store.setOptions({ ...opts, limits: { messageChars: 100, resultChars: 100 } });
					store.stop();
				}
				return changed;
			};
			await store.poll();
			for (let i = 0; i < 100 && !published.includes("a,b"); i++) await new Promise((r) => setTimeout(r, 10));
			expect(published).toEqual(["a,b"]);
		} finally {
			vi.unstubAllGlobals();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("JsonlTail", () => {
	it("re-reads after a failed open instead of treating the file as unchanged", async () => {
		const f = join(root, "t.jsonl");
		writeFileSync(f, rec({ a: 1 }));
		const tail = new JsonlTail(f);
		vi.spyOn(fsp, "open").mockRejectedValueOnce(eacces());
		await expect(tail.read()).rejects.toThrow("EACCES");
		const out = (await tail.read()) as Record<string, unknown>[];
		expect(out).toHaveLength(1);
		expect(out[0].a).toBe(1);
	});
});
