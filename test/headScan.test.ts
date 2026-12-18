import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { INITIAL_TAIL_BYTES, applyRecord, mergeHead, newSession, scanHead } from "../src/data/transcript";
import { SessionStore } from "../src/data/store";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "cc-head-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const line = (o: Record<string, unknown>) => JSON.stringify({ timestamp: "2026-12-18T10:00:00Z", ...o }) + "\n";
const prompt = (text: string, extra: Record<string, unknown> = {}) => line({ type: "user", message: { content: text }, ...extra });
const say = (text: string, id: string) => line({ type: "assistant", message: { id, content: [{ type: "text", text }], stop_reason: "end_turn" } });
/** About `bytes` of ordinary assistant records. */
const filler = (bytes: number) => {
	const one = say("x".repeat(2000), "fill");
	return one.repeat(Math.ceil(bytes / one.length));
};

describe("scanHead", () => {
	it("finds the first real prompt and the best title, then stops", async () => {
		const f = join(root, "s.jsonl");
		writeFileSync(
			f,
			line({ type: "attachment" }) +
				prompt("<system-reminder>injected</system-reminder>") +
				prompt("caveat", { isMeta: true }) +
				prompt("sidechain", { isSidechain: true }) +
				line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] } }) +
				prompt("Fix the flaky test in CI") +
				line({ type: "ai-title", aiTitle: "Fix flaky CI test" }) +
				filler(512 * 1024),
		);
		const h = await scanHead(f);
		expect(h.firstPrompt).toBe("Fix the flaky test in CI");
		expect(h.title).toEqual({ title: "Fix flaky CI test", source: "ai" });
		expect(h.scanned).toBeLessThan(statSync(f).size); // stopped early
	});

	it("prefers a rename over an AI title", async () => {
		const f = join(root, "s.jsonl");
		writeFileSync(f, prompt("hi") + line({ type: "custom-title", customTitle: "My rename" }) + line({ type: "ai-title", aiTitle: "AI title" }));
		expect((await scanHead(f)).title).toEqual({ title: "My rename", source: "custom" });
	});

	it("is bounded by maxBytes", async () => {
		const f = join(root, "s.jsonl");
		writeFileSync(f, filler(200 * 1024) + prompt("too late"));
		const h = await scanHead(f, 100 * 1024);
		expect(h.firstPrompt).toBeUndefined();
		expect(h.scanned).toBe(100 * 1024);
	});

	it("returns nothing for a missing file", async () => {
		expect(await scanHead(join(root, "nope.jsonl"))).toEqual({ scanned: 0 });
	});
});

describe("mergeHead", () => {
	it("replaces a tail-derived first prompt and only lets an outranking title win", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, JSON.parse(prompt("a later prompt from the tail")));
		applyRecord(m, { type: "ai-title", aiTitle: "Newer AI title" });
		mergeHead(m, { firstPrompt: "the real first prompt", title: { title: "Older AI title", source: "ai" }, scanned: 1 });
		expect(m.firstPrompt).toBe("the real first prompt");
		expect(m.title).toBe("Newer AI title");
		mergeHead(m, { title: { title: "Renamed", source: "custom" }, scanned: 1 });
		expect(m.title).toBe("Renamed");
	});

	it("keeps a rename over a later AI title in applyRecord too", () => {
		const m = newSession("s", "f", "d");
		applyRecord(m, { type: "custom-title", customTitle: "Renamed" });
		applyRecord(m, { type: "ai-title", aiTitle: "AI title" });
		expect(m.title).toBe("Renamed");
	});
});

describe("SessionStore with a transcript larger than the tail window", () => {
	it("recovers the title and first prompt from the head", async () => {
		const proj = join(root, "projects", "C--vault");
		mkdirSync(proj, { recursive: true });
		writeFileSync(
			join(proj, "big.jsonl"),
			prompt("Migrate the album reviews") + line({ type: "ai-title", aiTitle: "Album review migration" }) +
				filler(INITIAL_TAIL_BYTES + 512 * 1024) +
				prompt("now check the last ten") + say("Done.", "end"),
		);
		const store = new SessionStore({
			claudeDir: root, vaultPath: "C:\\vault", allProjects: false, pollMs: 1000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
			limits: { messageChars: 2000, resultChars: 6000 },
		});
		await store.poll();
		const v = store.get("big")!;
		expect(v.model.title).toBe("Album review migration");
		expect(v.model.firstPrompt).toBe("Migrate the album reviews");
		expect(v.model.lastPrompt).toBe("now check the last ten");
	});
});
