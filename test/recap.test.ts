import { describe, expect, it } from "vitest";
import { DEFAULT_TEXT_LIMITS } from "../src/data/types";
import { ReplayPlayer, ReplaySource, buildTimeline } from "../src/data/replay";
import { vaultRelative } from "../src/data/paths";
import { parseYaml } from "obsidian";
import { RECAP_END, RECAP_START, RecapData, collectRecap, fillTemplate, guard, localDateTime, mergeRecap, noteSessionId, recapMarkdown, recapProperties, vaultLinker } from "../src/recap/buildRecap";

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
		expect(md).toContain("```text\nTidy the notes\n```");
		expect(md).toContain("- [[Notes/Inbox|Inbox]] · 1 change");
		expect(md).toContain("| Edit | 2 | 1 |");
		expect(md).toContain("Edit: `String to replace not found in file.`");
		expect(md).toContain("- [x] `Sort inbox`");
		expect(md).toContain("- [ ] `File notes` *(in progress)*");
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
		expect(fillTemplate("$& {{recap}}", value, "$1")).toBe("$& \n$1"); // no replacement patterns, and a line of its own
	});
});

describe("recap review follow-ups", () => {
	const links = vaultLinker(VAULT);
	const withCwd = <T extends Record<string, unknown>>(rec: T, cwd: string) => ({ ...rec, cwd });

	it("resolve relative paths against the folder each call ran in", () => {
		const d = recap([
			user("Go", 0),
			withCwd(toolUse("r1", "Read", { file_path: "a.md" }, 1), "/vault/one"),
			toolResult("r1", 2),
			withCwd(toolUse("r2", "Read", { file_path: "a.md" }, 3), "/vault/two"),
			toolResult("r2", 4),
			withCwd(toolUse("w1", "Write", { file_path: "b.md", content: "x" }, 5), "C:\\work"),
			withCwd(toolResult("w1", 6), "D:\\elsewhere"), // the result's record doesn't move the file
		]);
		expect(d.files.map((f) => f.path)).toEqual(["/vault/one/a.md", "/vault/two/a.md", "C:\\work\\b.md"]);
		expect(d.files[2].edits).toBe(1);
	});

	it("tell files apart by case except on Windows paths", () => {
		const d = recap([
			user("Go", 0),
			toolUse("r1", "Read", { file_path: "/vault/Notes/A.md" }, 1),
			toolUse("r2", "Read", { file_path: "/vault/Notes/a.md" }, 2),
			toolUse("r3", "Read", { file_path: "C:\\Vault\\A.md" }, 3),
			toolUse("r4", "Read", { file_path: "c:/vault/a.md" }, 4),
			...["r1", "r2", "r3", "r4"].map((id, i) => toolResult(id, 5 + i)),
		]);
		expect(d.files.map((f) => [f.path, f.reads])).toEqual([
			["/vault/Notes/A.md", 1],
			["/vault/Notes/a.md", 1],
			["C:\\Vault\\A.md", 2],
		]);
	});

	it("leave sidechain records in the main file out of the lead's prompts and to-dos", () => {
		const side = { isSidechain: true };
		const d = recap([
			user("Go", 0),
			toolUse("t1", "TodoWrite", { todos: [{ content: "Lead's", status: "pending" }] }, 1),
			{ ...user("Sub-agent brief", 2), ...side },
			{ ...toolUse("t2", "TodoWrite", { todos: [{ content: "Sub-agent's", status: "pending" }] }, 3), ...side },
		]);
		expect(d.prompts.map((p) => p.text)).toEqual(["Go"]);
		expect(d.todos).toEqual([{ content: "Lead's", status: "pending" }]);
	});

	it("make quoted Templater and Dataview commands inert", () => {
		const d = recap([
			user("Run <% tp.system.prompt() %> please", 0),
			toolUse("b", "Bash", { command: "x" }, 1),
			toolResult("b", 2, true, "$= dv.pages()"),
		]);
		d.title = "Title <% evil %>";
		const md = recapMarkdown(d, links);
		expect(md).not.toContain("<%");
		expect(md).toContain("`\u200b$= dv.pages()`");
		expect(JSON.stringify(recapProperties(d, links))).not.toContain("<%");
	});
});

describe("recap second review", () => {
	it("count only reads that succeeded, and normalize absolute paths", () => {
		const d = recap([
			user("Go", 0),
			toolUse("r1", "Read", { file_path: "/vault/Notes/../Inbox.md" }, 1),
			toolResult("r1", 2),
			toolUse("r2", "Read", { file_path: "/vault/Inbox.md" }, 3),
			toolResult("r2", 4),
			toolUse("r3", "Read", { file_path: "/vault/missing.md" }, 5),
			toolResult("r3", 6, true, "File does not exist."),
			toolUse("r4", "Read", { file_path: "/vault/pending.md" }, 7), // no result yet
		]);
		expect(d.files).toEqual([{ path: "/vault/Inbox.md", reads: 2, edits: 0 }]);
	});

	it("link only files Obsidian has, inside the vault", () => {
		const links = vaultLinker("/vault", (rel) => rel !== ".claude/settings.json");
		expect(links.body("/vault/Inbox.md")).toBe("[[Inbox|Inbox]]");
		expect(links.body("/vault/.claude/settings.json")).toBe("`/vault/.claude/settings.json`");
		expect(links.property("/vault/.claude/settings.json")).toBe("/vault/.claude/settings.json");
		expect(links.body("/vault/../outside.md")).toBe("`/vault/../outside.md`");
		// Case counts outside Windows: /Vault isn't the vault at /vault.
		expect(vaultRelative("/Vault/Inbox.md", "/vault")).toBeUndefined();
		expect(vaultRelative("C:\\VAULT\\Inbox.md", "C:\\vault")).toBe("Inbox.md");
	});

	it("make Dataview queries and code blocks inert everywhere", () => {
		const d = recap([user("Try `$= dv.pages().length` and `= this.file.name`\n```dataviewjs\ndv.paragraph(1)\n```", 0), say("ok", 1)]);
		d.plan = "~~~dataview\nLIST\n~~~";
		const md = recapMarkdown(d, vaultLinker(VAULT));
		expect(md).not.toMatch(/`\$=|`=|```dataviewjs|~~~dataview/);
		// Inside the prompt's own longer fence, and the plan's (quoted in its callout).
		expect(md).toContain("````text\n");
		expect(md).toContain("\n```\u200bdataviewjs\n");
		expect(md).toContain("> ```markdown\n> ~~~\u200bdataview");
	});

	it("find the recap block by whole marker lines, outside code", () => {
		const block = `${RECAP_START}\nnew\n${RECAP_END}`;
		// The end marker was deleted, then a save added a new block: the next save replaces only the new one.
		const orphan = `${RECAP_START}\nold, end deleted\n\nMy notes.\n\n${RECAP_START}\nsecond\n${RECAP_END}\n`;
		expect(mergeRecap(orphan, block)).toBe(`${RECAP_START}\nold, end deleted\n\nMy notes.\n\n${block}\n`);
		// Markers mentioned in a sentence or shown in a code block aren't the block.
		const mentions = `See ${RECAP_START} and ${RECAP_END} inline.\n\n\`\`\`\n${RECAP_START}\n${RECAP_END}\n\`\`\`\n`;
		expect(mergeRecap(mentions, block)).toBe(mentions + "\n" + block + "\n");
	});
});

describe("recap third review", () => {
	it("make code-running fences, multi-line spans and <code> inert in any container", () => {
		const d = recap([user("Steps:\n- ```dataviewjs\n  dv.paragraph(1)\n  ```\n\nand `\n$= dv.pages()` and <code>$= 1</code>", 0), say("ok", 1)]);
		const md = recapMarkdown(d, vaultLinker(VAULT));
		expect(md).toContain("- ```\u200bdataviewjs");
		expect(md).toMatch(/`\n\u200b\$= dv\.pages\(\)`/);
		expect(md).not.toMatch(/<code/i);
		expect(md).toContain("<\u200bcode>");
		expect(guard("text ```js-engine\nx```")).toBe("text ```\u200bjs-engine\nx```");
	});

	it("don't take an inline ```code``` span for a fence when finding the block", () => {
		const block = `${RECAP_START}\nnew\n${RECAP_END}`;
		const note = `\`\`\`example\`\`\` is a code span.\n\n${RECAP_START}\nold\n${RECAP_END}\n`;
		expect(mergeRecap(note, block)).toBe(`\`\`\`example\`\`\` is a code span.\n\n${block}\n`);
	});

	it("put an inline {{recap}} on lines of its own, so saving again finds it", () => {
		const block = `${RECAP_START}\nfirst\n${RECAP_END}`;
		const note = fillTemplate("## Recap: {{recap}} (auto)\n> {{recap}}", () => undefined, block);
		expect(note).toBe(`## Recap: \n${block}\n (auto)\n> \n${block}`);
		const again = mergeRecap(note, `${RECAP_START}\nsecond\n${RECAP_END}`);
		expect(again.split(RECAP_START)).toHaveLength(3); // replaced in place, nothing appended
		expect(again).toContain("second");
	});

	it("read the session id from a note's own frontmatter", () => {
		const id = (text: string) => noteSessionId(text, parseYaml);
		expect(id("---\ntitle: x\nsession_id: abc-1\n---\nbody")).toBe("abc-1");
		expect(id('---\nsession_id: "abc-2"\n---\n')).toBe("abc-2");
		expect(id("---\r\nsession_id: 'abc-3' # mine\r\n---\r\n")).toBe("abc-3");
		expect(id("---\nsession_id:\n---\n")).toBeUndefined();
		expect(id("session_id: abc\n")).toBeUndefined(); // not frontmatter
	});

	it("reads the session id in any valid YAML style (#54)", () => {
		const id = (text: string) => noteSessionId(text, parseYaml);
		expect(id('---\n"session_id": abc-4\n---\n')).toBe("abc-4");
		expect(id("---\n'session_id': 'abc-5'\n---\n")).toBe("abc-5");
		expect(id("---\nsession_id: |-\n  abc-6\n---\n")).toBe("abc-6");
		expect(id("---\nsession_id: >\n  abc-7\n---\n")).toBe("abc-7");
		expect(id("---\n# a comment\nsession_id: abc-8 # and another\ntags: [a, b]\n---\n")).toBe("abc-8");
		expect(id("---\n{ session_id: abc-9, title: x }\n---\n")).toBe("abc-9");
		expect(id("---\nsession_id: 12345\n---\n")).toBe("12345");
		// A value with a colon or hash inside quotes stays whole.
		expect(id('---\nsession_id: "a:b#c"\n---\n')).toBe("a:b#c");
	});

	it("finds no session id in malformed or unusual frontmatter, without throwing", () => {
		const id = (text: string) => noteSessionId(text, parseYaml);
		expect(id("---\nsession_id: [unclosed\n---\n")).toBeUndefined();
		expect(id("---\n- session_id: abc\n---\n")).toBeUndefined(); // a list, not a mapping
		expect(id("---\nsession_id:\n  nested: abc\n---\n")).toBeUndefined();
		expect(id("---\nsession_id: true\n---\n")).toBeUndefined();
		expect(id("---\njust text\n---\n")).toBeUndefined();
		expect(noteSessionId("---\nsession_id: abc\n---\n", () => { throw new Error("bad"); })).toBeUndefined();
	});
});

describe("recap fourth review", () => {
	const Z = "\u200b";
	it("make every Datacore language inert", () => {
		for (const lang of ["datacore", "datacorejs", "datacorejsx", "datacorets", "datacoretsx", "dataview", "dataviewjs", "js-engine"])
			expect(guard("```" + lang + "\nx\n```"), lang).toBe("```" + Z + lang + "\nx\n```");
	});

	it("break a query wherever a code element's text can start", () => {
		expect(guard("```js\n$= dv.pages()\n```")).toBe("```js\n" + Z + "$= dv.pages()\n```"); // named fence
		expect(guard("~~~\n= this.file.name\n~~~")).toBe("~~~\n" + Z + "= this.file.name\n~~~"); // tilde fence
		expect(guard("Text\n\n    $= dv.pages()")).toBe("Text\n\n    " + Z + "$= dv.pages()"); // indented code
		expect(guard("> - $= x")).toBe("> - " + Z + "$= x"); // quoted list item
		expect(guard("$= dv.paragraph(1)")).toBe(Z + "$= dv.paragraph(1)"); // a title a template puts in backticks
		expect(guard("let a = 1; b == c")).toBe("let a = 1; b == c"); // ordinary code is untouched
	});

	it("keep <code> readable while making it inert", () => {
		expect(guard("Fix <code> styling")).toBe("Fix <" + Z + "code> styling");
	});

	it("skip markers in indented code and in fences inside lists", () => {
		const block = `${RECAP_START}\nnew\n${RECAP_END}`;
		const indented = `Example:\n\n    ${RECAP_START}\n    mine\n    ${RECAP_END}\n\n${RECAP_START}\nold\n${RECAP_END}\n`;
		expect(mergeRecap(indented, block)).toBe(`Example:\n\n    ${RECAP_START}\n    mine\n    ${RECAP_END}\n\n${block}\n`);
		const listed = `- \`\`\`markdown\n  ${RECAP_START}\n  mine\n  ${RECAP_END}\n  \`\`\`\n\n${RECAP_START}\nold\n${RECAP_END}\n`;
		expect(mergeRecap(listed, block)).toBe(`- \`\`\`markdown\n  ${RECAP_START}\n  mine\n  ${RECAP_END}\n  \`\`\`\n\n${block}\n`);
		// A list fence without example markers closes, and the real block after it is still found.
		const closed = `- \`\`\`js\n  x\n  \`\`\`\n\n${RECAP_START}\nold\n${RECAP_END}\n`;
		expect(mergeRecap(closed, block)).toBe(`- \`\`\`js\n  x\n  \`\`\`\n\n${block}\n`);
	});
});

describe("recap fifth review", () => {
	it("break a query after alternating list and quote markers", () => {
		expect(guard("- >     $= dv.paragraph(42)")).toBe("- >     \u200b$= dv.paragraph(42)");
		expect(guard("> 1. > = x")).toBe("> 1. > \u200b= x");
	});

	it("find the block again after a long prompt is cut inside a code block", () => {
		const long = "Look:\n```js\n" + "x();\n".repeat(600);
		const first = recapMarkdown(recap([user(long, 0), say("ok", 1)]), vaultLinker(VAULT));
		const note = `My notes.\n\n${first}\n`;
		const again = mergeRecap(note, `${RECAP_START}\nnew\n${RECAP_END}`);
		expect(again.split(RECAP_START)).toHaveLength(2); // replaced, not appended
		expect(again).toBe(`My notes.\n\n${RECAP_START}\nnew\n${RECAP_END}\n`);
		// A quoted fence left open by hand also ends with its quote.
		const open = `> \`\`\`js\n> x\n\n${RECAP_START}\nold\n${RECAP_END}\n`;
		expect(mergeRecap(open, "B")).toBe(`> \`\`\`js\n> x\n\nB\n`);
	});
});

describe("transcript text in recaps is inert by construction (#55)", () => {
	/** Text a transcript could hold that would run, load or render if a recap rendered it. */
	const ATTACKS = [
		"`$= dv.pages().length` and `= this.file.name`",
		"<% tp.system.prompt() %>",
		"```dataviewjs\ndv.paragraph(1)\n```",
		"~~~datacorejsx\nreturn 1\n~~~",
		"```js-engine\nreturn 1\n```",
		"<code>$= 1</code>",
		"![](https://example.com/pixel.png) ![[secret.png]] <img src=x> <iframe src=x></iframe>",
		"````\nescaped? ![](https://example.com/after-fence.png)\n````",
		"<!-- claudian-companion:recap -->",
	].join("\n");

	/** The lines of `md` outside fenced code blocks (quote markers removed), with inline code spans taken out. */
	function rendered(md: string): string[] {
		const out: string[] = [];
		let fence: string | undefined;
		for (const raw of md.split("\n")) {
			const line = raw.replace(/^(?:> ?)+/, "");
			const run = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
			if (fence) {
				if (run && run[0] === fence[0] && run.length >= fence.length && line.trim() === run) fence = undefined;
				continue;
			}
			if (run) {
				fence = run;
				continue;
			}
			out.push(line.replace(/(`+)[\s\S]*?\1/g, ""));
		}
		expect(fence, "every fence is closed").toBeUndefined();
		return out;
	}

	function attacked(): string {
		const d = recap([user(ATTACKS, 0), say("ok", 1)]);
		d.plan = `# Plan\n${ATTACKS}`;
		d.todos = [{ content: ATTACKS, status: "in_progress" }];
		d.agents = [{ name: ATTACKS, outputTokens: 1, failed: 0, finished: true }];
		return recapMarkdown(d, vaultLinker(VAULT));
	}

	it("puts prompts and the plan in fences the text can't close", () => {
		const md = attacked();
		expect(md).toMatch(/^`{5}text$/m); // longer than the prompt's own four-backtick run
		expect(md).toMatch(/^> `{5}markdown$/m);
		// Nothing quoted renders: no images, embeds, HTML or links outside code.
		const outside = rendered(md).join("\n");
		expect(outside).not.toMatch(/!\[|<img|<iframe|<code|<%|https:\/\/example\.com/i);
	});

	it("leaves no Dataview, Datacore, JS Engine or Templater trigger anywhere", () => {
		const md = attacked();
		expect(md).not.toMatch(/(`+[\s>]*|^[ \t>]*(?:[-*+][ \t]+)?)\$?=/m);
		expect(md).not.toMatch(/(`{3,}|~{3,})[ \t]*(dataview|datacore|js-engine)/i);
		expect(md).not.toMatch(/<%|<code/i);
		// The recap block can't be ended early.
		expect(md.match(/<!-- claudian-companion:recap -->/g)).toHaveLength(1);
	});

	it("shows to-dos and sub-agent names as inline code, sized to their backticks", () => {
		const d = recap([user("Go", 0)]);
		d.todos = [{ content: "Run ``npm test``", status: "completed" }];
		d.agents = [{ name: "**bold** [[link]]", outputTokens: 1, failed: 0, finished: true }];
		const md = recapMarkdown(d, vaultLinker(VAULT));
		expect(md).toContain("- [x] ``` Run ``npm test`` ```");
		expect(md).toContain("- `**bold** [[link]]` · ");
	});
});
