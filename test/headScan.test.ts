import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { INITIAL_TAIL_BYTES, JsonlTail, applyRecord, mergeHead, newSession, scanHead } from "../src/data/transcript";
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
		// Reads on only to finish the line crossing the limit, then stops.
		expect(h.scanned).toBeGreaterThanOrEqual(100 * 1024);
		expect(h.scanned).toBeLessThan(100 * 1024 + 64 * 1024 + 1);
	});

	it("finishes the line that crosses the limit, so the tail reader's skipped line isn't lost", async () => {
		const f = join(root, "s.jsonl");
		const head = line({ type: "attachment" });
		const first = prompt("The opening prompt " + "y".repeat(500));
		writeFileSync(f, head + first + filler(1024));
		// Limit falls in the middle of the prompt line, as when the tail window starts there.
		expect((await scanHead(f, head.length + 10)).firstPrompt).toMatch(/^The opening prompt/);
	});

	it("keeps UTF-8 characters intact across 64 KB chunk boundaries", async () => {
		const f = join(root, "s.jsonl");
		const pad = line({ type: "attachment", pad: "" });
		// Place a 4-byte emoji so that it straddles the 65,536-byte boundary.
		const before = 64 * 1024 - pad.length - Buffer.byteLength('{"timestamp":"2026-12-18T10:00:00Z","type":"user","message":{"content":"') - 2;
		const text = "a".repeat(before) + "🎸 review the album";
		writeFileSync(f, pad + prompt(text));
		const h = await scanHead(f);
		expect(h.firstPrompt).toBe(text);
		expect(h.firstPrompt).not.toContain("\uFFFD");
	});

	it("skips lines that parse to non-records, such as null", async () => {
		const f = join(root, "s.jsonl");
		writeFileSync(f, 'null\n42\n"text"\n' + prompt("still found"));
		expect((await scanHead(f)).firstPrompt).toBe("still found");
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

const opts = () => ({
	claudeDir: root, vaultPath: "C:\\vault", allProjects: false, pollMs: 1000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
	limits: { messageChars: 2000, resultChars: 6000 },
});

describe("SessionStore with a transcript larger than the tail window", () => {
	it("recovers the first prompt when the tail window starts inside its line", async () => {
		const proj = join(root, "projects", "C--vault");
		mkdirSync(proj, { recursive: true });
		const head = line({ type: "attachment" });
		const first = prompt("The real opening prompt " + "z".repeat(4000));
		const later = prompt("a later prompt");
		// Size the file so the 4 MB tail window starts 10 bytes into the opening prompt's line.
		const total = INITIAL_TAIL_BYTES + head.length + 10;
		const fillLen = total - head.length - first.length - later.length;
		const base = say("", "fill");
		const fill = say("x".repeat(fillLen - base.length), "fill");
		expect(head.length + first.length + fill.length + later.length).toBe(total);
		writeFileSync(join(proj, "edge.jsonl"), head + first + fill + later);
		const store = new SessionStore(opts());
		await store.poll();
		const m = store.get("edge")!.model;
		expect(m.firstPrompt).toMatch(/^The real opening prompt/);
		expect(m.lastPrompt).toBe("a later prompt");
	});

	it("recovers the title and first prompt from the head", async () => {
		const proj = join(root, "projects", "C--vault");
		mkdirSync(proj, { recursive: true });
		writeFileSync(
			join(proj, "big.jsonl"),
			prompt("Migrate the album reviews") + line({ type: "ai-title", aiTitle: "Album review migration" }) +
				filler(INITIAL_TAIL_BYTES + 512 * 1024) +
				prompt("now check the last ten") + say("Done.", "end"),
		);
		const store = new SessionStore(opts());
		await store.poll();
		const v = store.get("big")!;
		expect(v.model.title).toBe("Album review migration");
		expect(v.model.firstPrompt).toBe("Migrate the album reviews");
		expect(v.model.lastPrompt).toBe("now check the last ten");
	});
});

describe("exact window boundaries", () => {
	it("keeps a tail line that starts exactly where the tail window starts", async () => {
		const f = join(root, "s.jsonl");
		const a = prompt("before the window");
		const b = prompt("exactly at the window");
		writeFileSync(f, a + b);
		const tail = new JsonlTail(f, b.length); // window starts at the first byte of b
		const recs = (await tail.read()) as Record<string, any>[];
		expect(recs.map((r) => r.message.content)).toEqual(["exactly at the window"]);
	});

	it("recovers an opening prompt that starts exactly at the head-scan limit", async () => {
		const proj = join(root, "projects", "C--vault");
		mkdirSync(proj, { recursive: true });
		const base = line({ type: "attachment", pad: "" });
		const head = line({ type: "attachment", pad: "p".repeat(64 * 1024 - base.length) });
		expect(head.length).toBe(64 * 1024);
		const first = prompt("The opening prompt at byte 65536");
		const later = prompt("a later prompt");
		const total = INITIAL_TAIL_BYTES + 64 * 1024;
		const fillBase = say("", "fill");
		const fill = say("x".repeat(total - head.length - first.length - later.length - fillBase.length), "fill");
		writeFileSync(join(proj, "exact.jsonl"), head + first + fill + later);
		const store = new SessionStore(opts());
		await store.poll();
		expect(store.get("exact")!.model.firstPrompt).toBe("The opening prompt at byte 65536");
	});

	it("includes a line starting exactly at maxBytes in the head scan", async () => {
		const f = join(root, "s.jsonl");
		const base = line({ type: "attachment", pad: "" });
		// The limit sits on a 64 KB chunk boundary, so the first chunk ends with nothing pending.
		const head = line({ type: "attachment", pad: "p".repeat(64 * 1024 - base.length) });
		writeFileSync(f, head + prompt("right at the limit"));
		expect((await scanHead(f, 64 * 1024)).firstPrompt).toBe("right at the limit");
	});
});
