import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { claudeDirsFromSetting, findExtraClaudeDirs, uniqueDirs } from "../src/data/paths";
import { SessionStore, StoreOptions } from "../src/data/store";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "cc-dirs-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rec = (o: Record<string, unknown>) => JSON.stringify({ timestamp: new Date().toISOString(), ...o }) + "\n";

/** A session transcript in a Claude config folder, for the vault C:\vault. */
function session(configDir: string, id: string, prompt: string, mtime?: Date) {
	const proj = join(configDir, "projects", "C--vault");
	mkdirSync(proj, { recursive: true });
	const file = join(proj, `${id}.jsonl`);
	writeFileSync(file, rec({ type: "user", message: { content: prompt } }));
	if (mtime) utimesSync(file, mtime, mtime);
	return file;
}

const options = (claudeDir: string, extra: Partial<StoreOptions> = {}): StoreOptions => ({
	claudeDir, vaultPath: "C:\\vault", allProjects: false, pollMs: 1000, idleMinutes: 3, lookbackHours: 24, leadName: "Lead",
	limits: { messageChars: 2000, resultChars: 6000 },
	...extra,
});

describe("the Claude folders setting", () => {
	it("reads one folder per line, expanding ~ and skipping blanks, comments and repeats", () => {
		const home = join(root, "home");
		expect(claudeDirsFromSetting("~/.claude\n\n# work\n~/.claude-work\n~/.claude/", home, undefined)).toEqual([join(home, ".claude"), join(home, ".claude-work")]);
	});

	it("falls back to $CLAUDE_CONFIG_DIR, then ~/.claude", () => {
		expect(claudeDirsFromSetting("  ", "/h", "/env/claude")).toEqual(["/env/claude"]);
		expect(claudeDirsFromSetting("", join(root, "h"), undefined)).toEqual([join(root, "h", ".claude")]);
	});

	it("drops repeats that differ only by a trailing slash", () => {
		expect(uniqueDirs(["/a/b", "/a/b/", "/a/c"])).toEqual(["/a/b", "/a/c"]);
	});

	it("finds ~/.claude-* folders that hold a Claude config", async () => {
		mkdirSync(join(root, ".claude-work", "projects"), { recursive: true });
		mkdirSync(join(root, ".claude-old"), { recursive: true }); // no projects folder
		mkdirSync(join(root, ".claude", "projects"), { recursive: true }); // the default, named separately
		writeFileSync(join(root, ".claude-notes"), "a file");
		expect(await findExtraClaudeDirs(root)).toEqual([join(root, ".claude-work")]);
		expect(await findExtraClaudeDirs(join(root, "missing"))).toEqual([]);
	});
});

describe("SessionStore with several Claude folders", () => {
	it("shows the sessions of every folder", async () => {
		const personal = join(root, "personal");
		const work = join(root, "work");
		session(personal, "s-personal", "hello from personal");
		session(work, "s-work", "hello from work");
		const store = new SessionStore(options(`${personal}\n${work}`));
		await store.poll();
		expect(store.sessions().map((v) => v.model.id).sort()).toEqual(["s-personal", "s-work"]);
		expect(store.claudeDirOf(store.get("s-work")!.model)).toBe(work);
	});

	it("shows a session found in two folders once, read from the copy written to last", async () => {
		const a = join(root, "a");
		const b = join(root, "b");
		session(a, "same", "older copy", new Date(Date.now() - 60_000));
		const newer = session(b, "same", "newer copy");
		const store = new SessionStore(options(`${a}\n${b}`));
		await store.poll();
		expect(store.sessions()).toHaveLength(1);
		expect(store.get("same")!.model.file).toBe(newer);
		expect(store.get("same")!.model.firstPrompt).toBe("newer copy");
	});

	it("reads live status files from each folder", async () => {
		const a = join(root, "a");
		const b = join(root, "b");
		session(a, "s-a", "one");
		session(b, "s-b", "two");
		mkdirSync(join(b, "sessions"), { recursive: true });
		writeFileSync(join(b, "sessions", "x.json"), JSON.stringify({ sessionId: "s-b", status: "busy" }));
		const store = new SessionStore(options(`${a}\n${b}`));
		await store.poll();
		expect(store.get("s-b")!.live?.status).toBe("busy");
		expect(store.get("s-b")!.state).toBe("working");
	});
});
