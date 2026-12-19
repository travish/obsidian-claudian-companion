import { describe, expect, it } from "vitest";
import { DEFAULT_TEXT_LIMITS } from "../src/data/types";
import { ReplayPlayer, ReplaySource, buildTimeline } from "../src/data/replay";
import { vaultRelative } from "../src/data/paths";
import { RECAP_END, RECAP_START, RecapData, collectRecap, fillTemplate, localDateTime, mergeRecap, recapMarkdown, recapProperties, vaultLinker } from "../src/recap/buildRecap";

const T0 = Date.parse("2026-12-19T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const user = (content: unknown, s: number, extra: Record<string, unknown> = {}) => ({ type: "user", timestamp: at(s), message: { role: "user", content }, ...extra });
const assistant = (content: unknown[], s: number, model = "claude-opus-5-5", id = "m" + s) => ({
	type: "assistant",
	timestamp: at(s),
	message: { id, role: "assistant", model, content, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 10 } },
});
const toolUse = (id: string, name: string, input: Record<string, unknown>, s: number, model?: string) => assistant([{ type: "tool_use", id, name, input }], s, model, "m-" + id);
const toolResult = (id: string, s: number, isError = false, text = "ok") => user([{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }], s);
const say = (text: string, s: number) => assistant([{ type: "text", text }], s);
const init = { id: "s1", file: "f", projectDir: "d", limits: DEFAULT_TEXT_LIMITS, leadName: "Lead" };
const VAULT = "C:\\vault";

function recap(main: unknown[], subs: ReplaySource["subs"] = []): RecapData {
	const tl = buildTimeline({ main, subs, bytes: 0 });
	const model = new ReplayPlayer(tl, init).seek(tl.duration);
	model.cwd = VAULT;
	return collectRecap(tl.entries, model, "Tidy the notes");
}

const session = () => [
	user("Tidy the notes", 0),
	user("<command-name>/clear</command-name>", 1),
	toolUse("r1", "Read", { file_path: "C:\\vault\\Notes\\Inbox.md" }, 2),
	toolResult("r1", 3),
	toolUse("e1", "Edit", { file_path: "C:\\vault\\Notes\\Inbox.md", old_string: "a", new_string: "b" }, 4),
	toolResult("e1", 5),
	toolUse("e2", "Edit", { file_path: "C:\\vault\\Notes\\Inbox.md", old_string: "x", new_string: "y" }, 6),
	toolResult("e2", 7, true, "String to replace not found in file.\nmore detail"),
	toolUse("w1", "Write", { file_path: "D:\\elsewhere\\out.txt", content: "hi" }, 8, "claude-haiku-5-5"),
	toolResult("w1", 9),
	toolUse("t1", "TodoWrite", { todos: [{ content: "Sort inbox", status: "completed" }, { content: "File notes", status: "in_progress" }] }, 10),
	toolResult("t1", 11),
	say("Done.", 70),
	user("Thanks", 80),
];

describe("collecting a recap", () => {
	it("gathers prompts, files, tools, errors, to-dos and models from the whole timeline", () => {
		const d = recap(session());
		expect(d.prompts.map((p) => p.text)).toEqual(["Tidy the notes", "Thanks"]); // harness text left out
		expect(d.files).toEqual([
			{ path: "C:\\vault\\Notes\\Inbox.md", reads: 1, edits: 1 }, // the failed edit doesn't count
			{ path: "D:\\elsewhere\\out.txt", reads: 0, edits: 1 },
		]);
		expect(d.tools.get("Edit")).toEqual({ calls: 2, failed: 1 });
		expect(d.errors).toEqual([{ t: T0 + 7000, tool: "Edit", text: "String to replace not found in file." }]);
		expect(d.todos).toEqual([
			{ content: "Sort inbox", status: "completed" },
			{ content: "File notes", status: "in_progress" },
		]);
		expect(d.models).toEqual(["opus-5-5", "haiku-5-5"]);
		expect(d.start).toBe(T0);
		expect(d.end).toBe(T0 + 80_000);
		expect(d.outputTokens).toBeGreaterThan(0);
	});

	it("counts sub-agents, and only the lead's prompts", () => {
		const d = recap(
			[user("Go", 0), toolUse("a1", "Agent", { description: "Explore the vault", subagent_type: "Explore" }, 1), toolResult("a1", 9)],
			[{ agentId: "agent-x", meta: { agentType: "Explore", description: "Explore the vault", toolUseId: "a1" }, records: [user("Look around", 2), say("Found it", 5)] }],
		);
		expect(d.prompts.map((p) => p.text)).toEqual(["Go"]);
		expect(d.agents).toEqual([expect.objectContaining({ name: "Explore the vault", type: "Explore", finished: true })]);
	});
});

describe("recap notes", () => {
	const links = vaultLinker(VAULT);

	it("link vault files and name others by path", () => {
		expect(links.body("C:\\vault\\Notes\\Inbox.md")).toBe("[[Notes/Inbox|Inbox]]");
		expect(links.body("c:/VAULT/img/a.png")).toBe("[[img/a.png|a.png]]");
		expect(links.body("D:\\elsewhere\\out.txt")).toBe("`D:\\elsewhere\\out.txt`");
		expect(links.body("C:\\vault\\odd [1].md")).toBe("`C:\\vault\\odd [1].md`"); // not a safe link target
		expect(links.property("C:\\vault\\Notes\\Inbox.md")).toBe("[[Notes/Inbox]]");
		expect(links.property("D:\\elsewhere\\out.txt")).toBe("D:\\elsewhere\\out.txt");
		expect(vaultRelative("C:\\vaulted\\x.md", VAULT)).toBeUndefined();
	});

	it("have Bases-friendly properties", () => {
		const p = recapProperties(recap(session()), links);
		expect(p).toMatchObject({
			type: "claude-recap",
			session_id: "s1",
			started: localDateTime(T0),
			ended: localDateTime(T0 + 80_000),
			duration_minutes: 1,
			models: ["opus-5-5", "haiku-5-5"],
			agents: [],
			prompts: 2,
			errors: 1,
			files: ["[[Notes/Inbox]]", "D:\\elsewhere\\out.txt"],
		});
		expect(p.started).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
	});

	it("write the recap between markers, with every section", () => {
		const md = recapMarkdown(recap(session()), links);
		expect(md.startsWith(RECAP_START + "\n# Tidy the notes")).toBe(true);
		expect(md.endsWith(RECAP_END)).toBe(true);
		expect(md).toContain("> Tidy the notes");
		expect(md).toContain("- [[Notes/Inbox|Inbox]] · 1 change");
		expect(md).toContain("| Edit | 2 | 1 |");
		expect(md).toContain("Edit: `String to replace not found in file.`");
		expect(md).toContain("- [x] Sort inbox");
		expect(md).toContain("- [ ] File notes *(in progress)*");
		expect(md).not.toContain("## Plan");
	});

	it("give shell errors their output, and dates when the session runs over days", () => {
		const d = recap([user("Go", 0), toolUse("b", "Bash", { command: "git x" }, 1), toolResult("b", 2, true, "Exit code 1\n\ngit: 'x' is not a git command.")]);
		expect(d.errors[0].text).toBe("Exit code 1: git: 'x' is not a git command.");
		expect(recapMarkdown(d, links)).toMatch(/- \d\d:\d\d · Bash/);
		const days = recap([user("Go", 0), user("Next day", 26 * 3600)]);
		expect(recapMarkdown(days, links)).toMatch(/\*\*2\.\*\* \d{4}-\d\d-\d\d \d\d:\d\d/);
	});

	it("keep prompt text from ending the recap early", () => {
		const md = recapMarkdown(recap([user(`Quote ${RECAP_END} here`, 0), say("ok", 1)]), links);
		expect(md.indexOf(RECAP_END)).toBe(md.length - RECAP_END.length);
	});

	it("replace only the recap when saved again", () => {
		const old = `---\nsession_id: s1\n---\nMy notes above.\n\n${RECAP_START}\nold recap\n${RECAP_END}\n\nMy notes below.\n`;
		expect(mergeRecap(old, `${RECAP_START}\nnew\n${RECAP_END}`)).toBe(`---\nsession_id: s1\n---\nMy notes above.\n\n${RECAP_START}\nnew\n${RECAP_END}\n\nMy notes below.\n`);
		// No recap block any more (deleted by hand): the recap is added at the end.
		expect(mergeRecap("Just notes.\n", "B")).toBe("Just notes.\n\nB\n");
		expect(mergeRecap("", "B")).toBe("B\n");
	});

	it("fill a template, with the recap where {{recap}} is or else at the end", () => {
		const value = (k: string, f?: string) => (k === "title" ? "T" : k === "date" ? `date(${f ?? "default"})` : undefined);
		expect(fillTemplate("# {{title}}\n{{date:YYYY}} {{date}}\n{{recap}}\n{{unknown}}", value, "B")).toBe("# T\ndate(YYYY) date(default)\nB\n{{unknown}}");
		expect(fillTemplate("Notes", value, "B")).toBe("Notes\n\nB\n");
		expect(fillTemplate("$& {{recap}}", value, "$1")).toBe("$& $1"); // no replacement patterns
	});
});
