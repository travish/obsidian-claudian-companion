import { describe, expect, it } from "vitest";
import { sessionSource } from "../src/data/source";

describe("sessionSource", () => {
	it("tells Claudian from a terminal for Claude sessions", () => {
		expect(sessionSource("claude", "sdk-ts")).toBe("claudian");
		expect(sessionSource(undefined, "cli")).toBe("terminal");
	});

	it("tells Claudian from a terminal for Codex threads, by their originator", () => {
		expect(sessionSource("codex", "claudian")).toBe("claudian");
		expect(sessionSource("codex", "codex_cli_rs")).toBe("terminal");
		expect(sessionSource("codex", "codex_exec")).toBe("terminal");
	});

	it("knows nothing of other or missing values", () => {
		expect(sessionSource("codex", "Codex Desktop")).toBeUndefined();
		expect(sessionSource("claude", "claude-vscode")).toBeUndefined();
		expect(sessionSource("claude", "")).toBeUndefined();
		expect(sessionSource("claude", undefined)).toBeUndefined();
		// Each provider's values mean nothing to the other.
		expect(sessionSource("codex", "cli")).toBeUndefined();
		expect(sessionSource("claude", "claudian")).toBeUndefined();
	});
});
