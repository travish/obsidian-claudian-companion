import { promises as fsp } from "fs";
import { isMissing } from "./paths";
import { Agent, DEFAULT_TEXT_LIMITS, MAIN_AGENT, SessionModel, TextLimits, ToolCall } from "./types";

/** Keep memory bounded on long sessions. */
const MAX_EVENTS = 600;
/** Tool calls remembered per agent for the inspector. */
export const RECENT_TOOLS = 20;
/** Characters kept of a sub-agent's final report (its spawn call's result), whatever the result limit. */
export const REPORT_CHARS = 100_000;
/** When first opening a big transcript, only read its tail. */
export const INITIAL_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * Incremental reader for an append-only JSONL file. Each call to `read()`
 * returns the complete records appended since the previous call; a trailing
 * partial line is held back until it is finished.
 */
export class JsonlTail {
	private offset = -1;
	private partial = "";
	size = 0;
	mtimeMs = 0;

	constructor(public readonly path: string, private readonly initialTail = INITIAL_TAIL_BYTES) {}

	async read(): Promise<unknown[]> {
		let st;
		try {
			st = await fsp.stat(this.path);
		} catch (e) {
			// A deleted transcript has nothing new; other errors must fail the poll
			// rather than look like an empty session (see NeedsYouTracker).
			if (isMissing(e)) return [];
			throw e;
		}
		if (st.size === this.size && st.mtimeMs === this.mtimeMs && this.offset >= 0) return [];
		// Work on local copies and commit them only after a successful read, so a
		// failed open/read is retried in full on the next poll instead of being
		// skipped as "unchanged".
		let offset = this.offset;
		let partial = this.partial;
		let skipFirstLine = false;
		if (offset < 0 || st.size < offset) {
			// First read, or file was truncated/replaced.
			offset = Math.max(0, st.size - this.initialTail);
			skipFirstLine = offset > 0;
			partial = "";
		}
		let text = "";
		if (st.size > offset) {
			const fh = await fsp.open(this.path, "r");
			try {
				const buf = Buffer.alloc(st.size - offset);
				const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
				offset += bytesRead;
				text = buf.subarray(0, bytesRead).toString("utf8");
			} finally {
				await fh.close();
			}
		}
		this.offset = offset;
		this.partial = partial;
		this.size = st.size;
		this.mtimeMs = st.mtimeMs;
		return text ? this.feed(text, skipFirstLine) : [];
	}

	/** Exposed for tests: splits text into parsed records. */
	feed(text: string, skipFirstLine = false): unknown[] {
		const lines = (this.partial + text).split("\n");
		this.partial = lines.pop() ?? "";
		if (skipFirstLine) lines.shift();
		const out: unknown[] = [];
		for (const line of lines) {
			const t = line.trim();
			if (!t) continue;
			try {
				out.push(JSON.parse(t));
			} catch {
				/* corrupt line: skip */
			}
		}
		return out;
	}
}

export function newSession(id: string, file: string, projectDir: string, limits: TextLimits = DEFAULT_TEXT_LIMITS): SessionModel {
	return {
		limits,
		id,
		file,
		projectDir,
		agents: new Map([[MAIN_AGENT, newAgent(MAIN_AGENT, "Lead", true)]]),
		tools: new Map(),
		events: [],
		lastActivity: 0,
		countedMessages: new Set(),
		seenToolIds: new Set(),
	};
}

export function newAgent(id: string, name: string, isMain: boolean): Agent {
	return {
		id,
		name,
		isMain,
		outputTokens: 0,
		contextTokens: 0,
		firstActivity: 0,
		lastActivity: 0,
		finished: false,
		toolCounts: {},
		failedTools: 0,
		recentToolIds: [],
	};
}

type Rec = Record<string, any>;

function ts(rec: Rec): number {
	const t = rec.timestamp ? Date.parse(rec.timestamp) : NaN;
	return Number.isFinite(t) ? t : 0;
}

/** Text the harness injects into user turns; not something the person typed. */
function isInjected(text: string): boolean {
	const t = text.trimStart();
	return t.startsWith("<") || t.startsWith("[Request interrupted") || t.startsWith("Caveat:");
}

function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((c: Rec) => (c?.type === "text" ? c.text : c?.type === "image" ? "[image]" : ""))
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function clip(s: string, n: number): string {
	return n > 0 && s.length > n ? s.slice(0, n) + "\n…" : s;
}

function touch(model: SessionModel, agent: Agent, t: number) {
	if (!t) return;
	if (!agent.firstActivity) agent.firstActivity = t;
	if (t > agent.lastActivity) agent.lastActivity = t;
	if (t > model.lastActivity) model.lastActivity = t;
}

/** Apply one transcript record to the session model. */
export function applyRecord(model: SessionModel, rec: Rec, agentId: string = MAIN_AGENT): void {
	if (!rec || typeof rec !== "object") return;
	const agent = model.agents.get(agentId) ?? model.agents.get(MAIN_AGENT)!;
	const isMain = agentId === MAIN_AGENT;

	switch (rec.type) {
		case "ai-title":
			if (isMain && rec.aiTitle) model.title = rec.aiTitle;
			return;
		case "custom-title":
			if (isMain && rec.customTitle) model.title = rec.customTitle;
			return;
		case "summary":
			if (isMain && rec.summary && !model.title) model.title = rec.summary;
			return;
		case "cost-state":
			if (isMain && typeof rec.totalCostUSD === "number") model.costUSD = rec.totalCostUSD;
			return;
		case "user":
		case "assistant":
			break;
		default:
			return;
	}

	// Sidechain records in the main file belong to older-style sub-agents; skip them here.
	if (isMain && rec.isSidechain) return;
	const t = ts(rec);
	const msg = rec.message ?? {};
	if (isMain) {
		if (rec.cwd) model.cwd = rec.cwd;
		if (rec.entrypoint) model.entrypoint = rec.entrypoint;
	}

	if (rec.type === "user") {
		if (rec.isMeta) return;
		const content = msg.content;
		let promptText = "";
		if (typeof content === "string") {
			promptText = content;
		} else if (Array.isArray(content)) {
			for (const block of content as Rec[]) {
				if (block?.type === "tool_result") {
					const call = model.tools.get(block.tool_use_id);
					if (call) {
						const firstResult = call.end === undefined;
						call.end = t || call.start;
						call.isError = !!block.is_error;
						// A spawn call's result is the sub-agent's final report: keep far more of it.
						const limit = isAgentTool(call.name) ? REPORT_CHARS : model.limits.resultChars;
						call.result = clip(resultText(block.content), limit);
						const owner = model.agents.get(call.agentId);
						if (owner && firstResult && call.isError) owner.failedTools++;
					}
				} else if (block?.type === "text" && typeof block.text === "string") {
					promptText += (promptText ? "\n" : "") + block.text;
				}
			}
		}
		touch(model, agent, t);
		if (isMain) model.lastRole = "user";
		if (promptText && !isInjected(promptText)) {
			if (isMain && !model.firstPrompt) model.firstPrompt = promptText.slice(0, 200);
			if (!isMain && agent.firstPrompt === undefined) agent.firstPrompt = clip(promptText, REPORT_CHARS);
			if (isMain) model.lastPrompt = clip(promptText, model.limits.messageChars);
			pushEvent(model, { kind: "prompt", agentId, ts: t, text: clip(promptText, model.limits.messageChars) });
		}
		return;
	}

	// assistant
	if (msg.model && msg.model !== "<synthetic>") {
		agent.model = msg.model;
		if (isMain) model.model = msg.model;
	}
	const usage = msg.usage;
	if (usage && msg.id && !model.countedMessages.has(agentId + msg.id)) {
		model.countedMessages.add(agentId + msg.id);
		agent.outputTokens += usage.output_tokens ?? 0;
	}
	if (usage) {
		agent.contextTokens =
			(usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
	}
	touch(model, agent, t);
	if (isMain) {
		model.lastRole = "assistant";
		model.lastStopReason = msg.stop_reason ?? null;
	}
	if (!Array.isArray(msg.content)) return;
	for (const block of msg.content as Rec[]) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
			const text = block.text.trim();
			if (isMain) model.lastSay = text;
			else agent.lastSay = clip(text, REPORT_CHARS);
			pushEvent(model, { kind: "say", agentId, ts: t, text: clip(text, model.limits.messageChars) });
		} else if (block?.type === "tool_use" && block.id) {
			const call: ToolCall = {
				id: block.id,
				agentId,
				name: String(block.name ?? "tool"),
				input: (block.input ?? {}) as Record<string, unknown>,
				start: t,
			};
			// A replayed record (e.g. a transcript re-read after truncation) must not replace the
			// existing call: that would drop its result and let a replayed failure count twice.
			// `seenToolIds` outlives eviction from `model.tools` (see pushEvent), so old calls stay deduplicated.
			if (model.seenToolIds.has(call.id)) continue;
			model.seenToolIds.add(call.id);
			agent.toolCounts[call.name] = (agent.toolCounts[call.name] ?? 0) + 1;
			agent.recentToolIds.push(call.id);
			if (agent.recentToolIds.length > RECENT_TOOLS) agent.recentToolIds.shift();
			model.tools.set(call.id, call);
			pushEvent(model, { kind: "tool", agentId, ts: t, toolId: call.id });
		}
	}
}

/** Insert keeping events in timestamp order (sub-agent files are read after the main file). */
function pushEvent(model: SessionModel, ev: SessionModel["events"][number]) {
	const evs = model.events;
	let i = evs.length;
	while (i > 0 && evs[i - 1].ts > ev.ts) i--;
	evs.splice(i, 0, ev);
	if (model.events.length > MAX_EVENTS) {
		const dropped = model.events.splice(0, model.events.length - MAX_EVENTS);
		for (const d of dropped) {
			if (!d.toolId) continue;
			const call = model.tools.get(d.toolId);
			// Keep pending calls and calls that spawned sub-agents.
			if (call && call.end !== undefined && !isAgentTool(call.name)) model.tools.delete(d.toolId);
		}
	}
}

export function isAgentTool(name: string): boolean {
	return name === "Agent" || name === "Task";
}

/** Sub-agent meta file (`agent-<id>.meta.json`). */
export interface SubagentMeta {
	agentType?: string;
	description?: string;
	toolUseId?: string;
	model?: string;
	finished?: boolean;
}

export function registerSubagent(model: SessionModel, agentId: string, meta: SubagentMeta | undefined): Agent {
	let agent = model.agents.get(agentId);
	if (!agent) {
		agent = newAgent(agentId, meta?.description || meta?.agentType || "Sub-agent", false);
		model.agents.set(agentId, agent);
	}
	if (meta) {
		agent.type = meta.agentType ?? agent.type;
		if (meta.description) agent.name = meta.description;
		agent.spawnToolUseId = meta.toolUseId ?? agent.spawnToolUseId;
		if (meta.model) agent.model = agent.model ?? meta.model;
		if (meta.finished) agent.finished = true;
	}
	linkSubagent(model, agent);
	return agent;
}

/** Resolve parent and finished state from the spawning tool call. */
export function linkSubagent(model: SessionModel, agent: Agent): void {
	if (agent.isMain) return;
	const call = agent.spawnToolUseId ? model.tools.get(agent.spawnToolUseId) : undefined;
	agent.parentId = call?.agentId ?? agent.parentId ?? MAIN_AGENT;
	if (call?.end !== undefined) agent.finished = true;
	if (call && !agent.type && typeof call.input.subagent_type === "string") agent.type = call.input.subagent_type;
}
