import { t } from "../i18n";
import { Rec } from "./json";
import { DemoTranscript, MAIN_AGENT, SessionModel, TextLimits } from "./types";
import { SubagentMeta, applyRecord, linkSubagent, newSession, registerSubagent, setTitle } from "./transcript";

/**
 * Demo mode (#14): a fictional Claude Code session, played in a loop instead of the real sessions.
 * It is for screenshots that show no real work, for a first look before any session exists, and
 * for trying the views. Its records are Claude Code transcript records, applied with
 * `applyRecord` as the real ones are, so the board, the call, replay and recaps all work on it.
 */

export const DEMO_SESSION_ID = "claudian-companion-demo";
export const DEMO_TITLE = "Show catalog dates the short way";
const SUB_AGENT = "agent-demo-explore";
const SPAWN_ID = "toolu_demo_spawn";
const MODEL = "claude-sonnet-5-6";
const CWD = "/home/demo/seed-catalog";

/** A record of the script, `at` milliseconds after the loop starts. */
interface Step {
	at: number;
	agentId?: string;
	rec: Rec;
}

/** How long one loop lasts: the script, then a pause on the finished session. */
export const DEMO_LOOP_MS = 120_000;

const file = (rel: string) => `${CWD}/${rel}`;

/** The demo script: each record with its offset from the start of the loop, in order. */
export function demoScript(): Step[] {
	const steps: Step[] = [];
	let msg = 0;
	let context = 18_000;
	const s = (sec: number, rec: Rec, agentId?: string) => steps.push({ at: sec * 1000, agentId, rec });
	const prompt = (sec: number, text: string, agentId?: string) => s(sec, { type: "user", message: { role: "user", content: text } }, agentId);
	const assistant = (sec: number, content: Rec[], stop: "tool_use" | "end_turn", agentId?: string) => {
		context += 1_500;
		s(
			sec,
			{
				type: "assistant",
				message: {
					id: `msg_demo_${++msg}`,
					role: "assistant",
					model: MODEL,
					content,
					stop_reason: stop,
					usage: { input_tokens: 40, cache_read_input_tokens: context, output_tokens: 120 + 37 * msg },
				},
			},
			agentId,
		);
	};
	const say = (text: string): Rec => ({ type: "text", text });
	const use = (id: string, name: string, input: Rec): Rec => ({ type: "tool_use", id, name, input });
	const result = (sec: number, id: string, content: string, isError = false, agentId?: string) =>
		s(sec, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } }, agentId);
	const todos = (done: number) => ({
		todos: ["Find where catalog dates are formatted", "Show dates as \"Mar 14\"", "Run the tests"].map((content, i) => ({
			content,
			status: i < done ? "completed" : i === done ? "in_progress" : "pending",
			activeForm: content,
		})),
	});

	s(0, { type: "ai-title", aiTitle: DEMO_TITLE });
	prompt(0, "The seed catalog shows sowing dates as 2027-03-14T00:00:00Z. Show them as \"Mar 14\" instead, and fix any test that breaks.");
	assistant(3, [say("I'll find where the catalog formats its dates first."), use("toolu_demo_todo1", "TodoWrite", todos(0))], "tool_use");
	result(4, "toolu_demo_todo1", "Todos have been modified successfully.");
	assistant(6, [use(SPAWN_ID, "Agent", { subagent_type: "Explore", description: "Find date formatting", prompt: "Find where sowing dates are turned into text in the seed catalog, and list the files." })], "tool_use");

	// The sub-agent, in its own transcript.
	prompt(7, "Find where sowing dates are turned into text in the seed catalog, and list the files.", SUB_AGENT);
	assistant(10, [use("toolu_demo_grep", "Grep", { pattern: "toISOString", path: file("src") })], "tool_use", SUB_AGENT);
	result(11, "toolu_demo_grep", "src/catalog/format.ts\nsrc/catalog/format.test.ts", false, SUB_AGENT);
	assistant(14, [use("toolu_demo_read1", "Read", { file_path: file("src/catalog/format.ts") })], "tool_use", SUB_AGENT);
	result(15, "toolu_demo_read1", "export function sowingDate(d: Date): string {\n\treturn d.toISOString();\n}\n", false, SUB_AGENT);
	assistant(19, [say("Dates are formatted in one place: `sowingDate` in src/catalog/format.ts. Its test is src/catalog/format.test.ts.")], "end_turn", SUB_AGENT);
	result(20, SPAWN_ID, "Dates are formatted in one place: `sowingDate` in src/catalog/format.ts. Its test is src/catalog/format.test.ts.");

	assistant(22, [use("toolu_demo_todo2", "TodoWrite", todos(1))], "tool_use");
	result(23, "toolu_demo_todo2", "Todos have been modified successfully.");
	assistant(25, [use("toolu_demo_read2", "Read", { file_path: file("src/catalog/format.ts") })], "tool_use");
	result(26, "toolu_demo_read2", "export function sowingDate(d: Date): string {\n\treturn d.toISOString();\n}\n");
	assistant(
		29,
		[
			use("toolu_demo_edit1", "Edit", {
				file_path: file("src/catalog/format.ts"),
				old_string: "\treturn d.toISOString();",
				new_string: '\treturn d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });',
			}),
		],
		"tool_use",
	);
	result(30, "toolu_demo_edit1", "The file src/catalog/format.ts has been updated.");
	assistant(32, [use("toolu_demo_todo3", "TodoWrite", todos(2)), use("toolu_demo_test1", "Bash", { command: "npm test", description: "Run the tests" })], "tool_use");
	result(33, "toolu_demo_todo3", "Todos have been modified successfully.");
	result(
		41,
		"toolu_demo_test1",
		[
			" FAIL  src/catalog/format.test.ts > sowingDate > formats a date",
			"AssertionError: expected 'Mar 14' to be '2027-03-14T00:00:00.000Z'",
			"",
			" Test Files  1 failed | 5 passed (6)",
			"      Tests  1 failed | 23 passed (24)",
		].join("\n"),
		true,
	);
	assistant(
		44,
		[
			say("One test still expects the old date. Before I change it, one question."),
			use("toolu_demo_ask", "AskUserQuestion", {
				questions: [
					{
						question: "Should dates in another year show the year too?",
						header: "Year",
						options: [
							{ label: "Yes, for other years", description: "\"Mar 14\" this year, \"Mar 14, 2028\" otherwise" },
							{ label: "No, never", description: "Always \"Mar 14\"" },
						],
						multiSelect: false,
					},
				],
			}),
		],
		"tool_use",
	);
	// The question waits for an answer for a while: the session needs you.
	result(64, "toolu_demo_ask", 'User has answered your questions: "Should dates in another year show the year too?"="No, never".');
	assistant(
		67,
		[
			use("toolu_demo_edit2", "Edit", {
				file_path: file("src/catalog/format.test.ts"),
				old_string: 'expect(sowingDate(new Date("2027-03-14"))).toBe("2027-03-14T00:00:00.000Z");',
				new_string: 'expect(sowingDate(new Date("2027-03-14"))).toBe("Mar 14");',
			}),
		],
		"tool_use",
	);
	result(68, "toolu_demo_edit2", "The file src/catalog/format.test.ts has been updated.");
	assistant(70, [use("toolu_demo_test2", "Bash", { command: "npm test", description: "Run the tests" })], "tool_use");
	result(77, "toolu_demo_test2", [" Test Files  6 passed (6)", "      Tests  24 passed (24)"].join("\n"));
	assistant(79, [use("toolu_demo_todo4", "TodoWrite", todos(3))], "tool_use");
	result(80, "toolu_demo_todo4", "Todos have been modified successfully.");
	assistant(
		83,
		[
			say(
				[
					"Sowing dates now show as \"Mar 14\" across the catalog. What changed:",
					"",
					"- **`src/catalog/format.ts`**: `sowingDate` formats the date as a short month and day, in UTC so a date never shifts by a day.",
					"- **`src/catalog/format.test.ts`**: the test expects \"Mar 14\" instead of the ISO date.",
					"",
					"As you asked, dates in another year show without the year too. All 24 tests pass.",
				].join("\n"),
			),
		],
		"end_turn",
	);
	return steps;
}

const DEMO_META: Record<string, SubagentMeta> = {
	[SUB_AGENT]: { agentType: "Explore", description: "Find date formatting", toolUseId: SPAWN_ID, model: MODEL },
};

/**
 * The demo session as it plays: `tick` applies the records due by then, and starts the script over
 * once a loop is done. The records played so far are kept on the model (`demo`) for replay and recaps.
 */
export class DemoSession {
	model!: SessionModel;
	private readonly steps = demoScript();
	private start = 0;
	private next = 0;

	constructor(
		private limits: TextLimits,
		private leadName: string,
	) {}

	/** Apply the records due at `now`; returns whether the session changed. */
	tick(now: number): boolean {
		if (!this.start || now - this.start >= DEMO_LOOP_MS || now < this.start) this.restart(now);
		let changed = false;
		while (this.next < this.steps.length && this.start + this.steps[this.next].at <= now) {
			this.apply(this.steps[this.next++]);
			changed = true;
		}
		if (changed) for (const a of this.model.agents.values()) linkSubagent(this.model, a);
		return changed;
	}

	private restart(now: number) {
		this.start = now;
		this.next = 0;
		const m = newSession(DEMO_SESSION_ID, "", "", this.limits);
		m.agents.get(MAIN_AGENT)!.name = this.leadName || t("call.lead");
		m.demo = { main: [], subs: [] };
		// Known from the start, as Claudian would show it.
		setTitle(m, DEMO_TITLE, "ai");
		this.model = m;
	}

	private apply(step: Step) {
		const demo = this.model.demo as DemoTranscript;
		const rec: Rec = { ...step.rec, timestamp: new Date(this.start + step.at).toISOString(), sessionId: DEMO_SESSION_ID, cwd: CWD, entrypoint: "sdk-ts" };
		const agentId = step.agentId ?? MAIN_AGENT;
		if (agentId === MAIN_AGENT) demo.main.push(rec);
		else {
			let sub = demo.subs.find((x) => x.agentId === agentId);
			if (!sub) {
				sub = { agentId, meta: DEMO_META[agentId], records: [] };
				demo.subs.push(sub);
				registerSubagent(this.model, agentId, sub.meta);
			}
			sub.records.push(rec);
		}
		applyRecord(this.model, rec, agentId);
	}
}
