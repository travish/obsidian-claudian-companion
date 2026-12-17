import { Indicators, LiveStatus, SessionModel, SessionState, ToolCall } from "./types";
import { isAgentTool } from "./transcript";

export interface ClassifyOptions {
	/** Quiet for this long → idle. */
	idleMs: number;
	/** Quiet for this long → done. */
	doneMs: number;
}

export const DEFAULT_CLASSIFY: ClassifyOptions = { idleMs: 3 * 60_000, doneMs: 60 * 60_000 };

/** Activity within this window counts as "working". */
const RECENT_MS = 20_000;
/** A pending tool call that is normally instant but has no result after this long is probably a permission prompt. */
const PERMISSION_HINT_MS = 10_000;
const LONG_TOOL_MS = 60_000;

/** Tools that ask the person something and block until answered. */
const ASKING_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
/** Tools that can legitimately run for a long time. */
const SLOW_TOOLS = new Set(["Bash", "PowerShell", "Agent", "Task", "WebFetch", "WebSearch", "Monitor", "Skill"]);

export function pendingTools(model: SessionModel): ToolCall[] {
	const out: ToolCall[] = [];
	for (const call of model.tools.values()) if (call.end === undefined) out.push(call);
	return out.sort((a, b) => b.start - a.start);
}

export function classify(
	model: SessionModel,
	now: number,
	live?: LiveStatus,
	opts: ClassifyOptions = DEFAULT_CLASSIFY,
): SessionState {
	const age = now - model.lastActivity;
	const liveStatus = live?.status?.toLowerCase() ?? "";
	const pending = pendingTools(model).filter((c) => !isAgentTool(c.name) || age < opts.doneMs);

	if (/wait|input|permission|block|attention/.test(liveStatus)) return "needs-you";
	if (age < opts.doneMs) {
		if (pending.some((c) => ASKING_TOOLS.has(c.name))) return "needs-you";
		if (pending.some((c) => !SLOW_TOOLS.has(c.name) && now - c.start > PERMISSION_HINT_MS)) return "needs-you";
	}
	if (liveStatus === "busy") return "working";
	if (pending.length > 0 && age < opts.doneMs) return "working";

	const turnEnded = model.lastRole === "assistant" && model.lastStopReason !== "tool_use" && model.lastStopReason !== null;
	if (!turnEnded && age < RECENT_MS) return "working";
	// Prompt sent, model hasn't answered yet.
	if (model.lastRole === "user" && age < opts.idleMs) return "working";

	if (age >= opts.doneMs) return "done";
	if (age >= opts.idleMs) return "idle";
	if (turnEnded && model.lastSay?.trimEnd().endsWith("?")) return "needs-you";
	return "waiting";
}

export function indicators(model: SessionModel, now: number, opts: ClassifyOptions = DEFAULT_CLASSIFY): Indicators {
	const pending = pendingTools(model);
	const longTool = pending.find((c) => !isAgentTool(c.name) && now - c.start > LONG_TOOL_MS && now - c.start < opts.doneMs);
	const turnEnded = model.lastRole === "assistant" && model.lastStopReason !== "tool_use" && model.lastStopReason !== null;
	const age = now - model.lastActivity;
	const quiet = !turnEnded && age > opts.idleMs && age < opts.doneMs;

	const recent: ToolCall[] = [];
	for (let i = model.events.length - 1; i >= 0 && recent.length < 30; i--) {
		const ev = model.events[i];
		const call = ev.toolId ? model.tools.get(ev.toolId) : undefined;
		if (call) recent.push(call);
	}
	const failures = recent.slice(0, 20).filter((c) => c.isError).length;
	const counts = new Map<string, number>();
	let looping = false;
	for (const c of recent) {
		if (c.name === "TodoWrite" || c.name === "TaskUpdate") continue;
		const key = c.name + JSON.stringify(c.input);
		const n = (counts.get(key) ?? 0) + 1;
		counts.set(key, n);
		if (n >= 3) looping = true;
	}
	return { longTool, quiet, failures, looping };
}

/** The tool call to feature for a session: newest pending, else newest overall. */
export function currentTool(model: SessionModel): ToolCall | undefined {
	const pending = pendingTools(model).filter((c) => !isAgentTool(c.name));
	if (pending.length) return pending[0];
	for (let i = model.events.length - 1; i >= 0; i--) {
		const id = model.events[i].toolId;
		if (id && model.tools.has(id)) return model.tools.get(id);
	}
	return undefined;
}
