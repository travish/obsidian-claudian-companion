import { describe, expect, it } from "vitest";
import { NeedsYouTracker, inQuietHours, parseClock } from "../src/data/needsYou";
import { newSession } from "../src/data/transcript";
import { SessionState, SessionView } from "../src/data/types";

const view = (id: string, state: SessionState): SessionView => ({
	model: newSession(id, "", ""),
	state,
	indicators: { quiet: false, failures: 0, looping: false },
});
const ids = (vs: SessionView[]) => vs.map((v) => v.model.id);

describe("NeedsYouTracker", () => {
	it("does not alert for sessions already waiting at startup", () => {
		const t = new NeedsYouTracker(2);
		expect(t.update([view("a", "needs-you")], 0)).toEqual([]);
		expect(t.update([view("a", "needs-you")], 1)).toEqual([]);
		expect(t.update([view("a", "needs-you")], 2)).toEqual([]);
	});

	it("alerts once after the state holds for the confirm count", () => {
		const t = new NeedsYouTracker(2);
		t.update([view("a", "working")], 0);
		expect(t.update([view("a", "needs-you")], 1)).toEqual([]);
		expect(ids(t.update([view("a", "needs-you")], 2))).toEqual(["a"]);
		expect(t.update([view("a", "needs-you")], 3)).toEqual([]);
	});

	it("ignores a single-poll blip", () => {
		const t = new NeedsYouTracker(2);
		t.update([view("a", "working")], 0);
		t.update([view("a", "needs-you")], 1);
		t.update([view("a", "working")], 2);
		expect(t.update([view("a", "needs-you")], 3)).toEqual([]);
	});

	it("alerts again after the session leaves and re-enters needs-you", () => {
		const t = new NeedsYouTracker(1);
		t.update([], 0);
		expect(ids(t.update([view("a", "needs-you")], 1))).toEqual(["a"]);
		t.update([view("a", "working")], 2);
		expect(ids(t.update([view("a", "needs-you")], 3))).toEqual(["a"]);
	});

	it("does not re-alert when a session briefly disappears from the list", () => {
		const t = new NeedsYouTracker(1);
		t.update([], 0);
		expect(ids(t.update([view("a", "needs-you")], 1))).toEqual(["a"]);
		t.update([], 2);
		expect(t.update([view("a", "needs-you")], 3)).toEqual([]);
	});

	it("restarts the confirmation count when a session is missing from a poll", () => {
		const t = new NeedsYouTracker(2);
		t.update([view("a", "working")], 0);
		expect(t.update([view("a", "needs-you")], 1)).toEqual([]);
		t.update([], 2);
		expect(t.update([view("a", "needs-you")], 3)).toEqual([]);
		expect(ids(t.update([view("a", "needs-you")], 4))).toEqual(["a"]);
	});

	it("does not count a failed poll as a consecutive observation", () => {
		const t = new NeedsYouTracker(2);
		t.update([view("a", "working")], 0);
		expect(t.update([view("a", "needs-you")], 1)).toEqual([]);
		t.pollFailed();
		expect(t.update([view("a", "needs-you")], 3)).toEqual([]);
		expect(ids(t.update([view("a", "needs-you")], 4))).toEqual(["a"]);
	});

	it("keeps startup suppression until the first successful poll", () => {
		const t = new NeedsYouTracker(1);
		t.pollFailed();
		t.pollFailed();
		// First successful snapshot: sessions already waiting are treated as seen.
		expect(t.update([view("a", "needs-you")], 1)).toEqual([]);
		expect(t.update([view("a", "needs-you")], 2)).toEqual([]);
	});

	it("does not re-alert after a failed poll", () => {
		const t = new NeedsYouTracker(1);
		t.update([], 0);
		expect(ids(t.update([view("a", "needs-you")], 1))).toEqual(["a"]);
		t.pollFailed();
		expect(t.update([view("a", "needs-you")], 2)).toEqual([]);
	});

	it("tracks sessions independently", () => {
		const t = new NeedsYouTracker(1);
		t.update([view("a", "working"), view("b", "waiting")], 0);
		expect(ids(t.update([view("a", "needs-you"), view("b", "needs-you")], 1))).toEqual(["a", "b"]);
	});
});

describe("quiet hours", () => {
	const at = (h: number, m = 0) => new Date(2026, 11, 17, h, m);
	it("parses clock strings", () => {
		expect(parseClock("07:30")).toBe(450);
		expect(parseClock("0:00")).toBe(0);
		expect(parseClock("24:00")).toBeUndefined();
		expect(parseClock("7pm")).toBeUndefined();
	});
	it("handles ranges within a day", () => {
		expect(inQuietHours(at(13), "12:00", "14:00")).toBe(true);
		expect(inQuietHours(at(14), "12:00", "14:00")).toBe(false);
	});
	it("handles ranges past midnight", () => {
		expect(inQuietHours(at(23), "22:00", "07:00")).toBe(true);
		expect(inQuietHours(at(3), "22:00", "07:00")).toBe(true);
		expect(inQuietHours(at(7), "22:00", "07:00")).toBe(false);
		expect(inQuietHours(at(12), "22:00", "07:00")).toBe(false);
	});
	it("is off for equal or malformed times", () => {
		expect(inQuietHours(at(12), "10:00", "10:00")).toBe(false);
		expect(inQuietHours(at(12), "", "07:00")).toBe(false);
	});
});
