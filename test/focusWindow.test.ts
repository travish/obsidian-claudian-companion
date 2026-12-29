import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusWindow } from "../src/ui/internals";

const electron = vi.hoisted<{ remote: unknown }>(() => ({ remote: undefined }));
vi.mock("electron", () => ({
	get remote() {
		return electron.remote;
	},
}));

const calls: string[] = [];
const electronWindow = (minimized: boolean) => ({
	isMinimized: () => minimized,
	restore: () => calls.push("restore"),
	show: () => calls.push("show"),
	focus: () => calls.push("focus"),
});

beforeEach(() => {
	calls.length = 0;
	vi.stubGlobal("window", { focus: () => calls.push("window.focus") });
});
afterEach(() => vi.unstubAllGlobals());

describe("bringing Obsidian to the front (#144)", () => {
	it("restores a minimized window", () => {
		electron.remote = { getCurrentWindow: () => electronWindow(true) };
		focusWindow();
		expect(calls).toEqual(["restore", "show", "focus"]);
	});

	it("doesn't restore a window that isn't minimized (that would undo maximizing)", () => {
		electron.remote = { getCurrentWindow: () => electronWindow(false) };
		focusWindow();
		expect(calls).toEqual(["show", "focus"]);
	});

	it.each([
		["no remote", undefined],
		["no getCurrentWindow", {}],
		["no window", { getCurrentWindow: () => null }],
		["an error", { getCurrentWindow: () => { throw new Error("remote is disabled"); } }],
	])("falls back to window.focus() with %s", (_, remote) => {
		electron.remote = remote;
		focusWindow();
		expect(calls).toEqual(["window.focus"]);
	});
});
