import { promises as fsp } from "fs";
import { isMissing } from "./paths";
import { Rec, asText, finite, parseJson, rec as asRec, scalar } from "./json";
import { keepImage, webInfo } from "./toolResults";
import { testSummary } from "./testSummary";
import { planFromAttachment, planFromFileResult, planFromResult, planFromToolUse } from "./plan";
import { Agent, DEFAULT_TEXT_LIMITS, MAIN_AGENT, SessionModel, TextLimits, TITLE_RANK, TitleSource, ToolCall } from "./types";

/** Keep memory bounded on long sessions. */
export const MAX_EVENTS = 600;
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
	/**
	 * Byte offset where reading began on the first (or a post-truncation) read. Greater than 0 means
	 * the head of the file was skipped, so its title and first prompt need `scanHead`.
	 */
	startOffset = 0;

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
		let startOffset = this.startOffset;
		if (offset < 0 || st.size < offset) {
			// First read, or file was truncated/replaced.
			offset = Math.max(0, st.size - this.initialTail);
			// The first line in the window may be partial, so it is dropped. Start one byte early: if that
			// byte is a newline, the dropped "line" is empty and a line starting exactly at the window is kept.
			if (offset > 0) offset--;
			skipFirstLine = offset > 0;
			startOffset = offset;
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
		this.startOffset = startOffset;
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

/** How much of a transcript's head to scan for its title and first prompt when only the tail was read. */
export const HEAD_SCAN_BYTES = 1024 * 1024;
const HEAD_CHUNK = 64 * 1024;
/** How far past the scan limit to read to finish the line that crosses it. */
const HEAD_OVERRUN = 1024 * 1024;

export interface HeadInfo {
	title?: { title: string; source: TitleSource };
	firstPrompt?: string;
	/** Bytes actually scanned. */
	scanned: number;
}

/**
 * Read the start of a transcript, up to `maxBytes`, for the session title and the first prompt the
 * person typed. Stops early once both are found. Reads in chunks and only parses whole lines.
 * A missing file gives an empty result; other errors are thrown (see `isMissing`).
 */
export async function scanHead(path: string, maxBytes = HEAD_SCAN_BYTES): Promise<HeadInfo> {
	const info: HeadInfo = { scanned: 0 };
	let fh;
	try {
		fh = await fsp.open(path, "r");
	} catch (e) {
		if (isMissing(e)) return info;
		throw e;
	}
	const take = (line: string) => {
		if (!line.trim()) return;
		let rec: Rec | undefined;
		try {
			rec = asRec(parseJson(line));
		} catch {
			return;
		}
		// JSON.parse accepts `null`, numbers etc.; skip anything that isn't a record, as applyRecord does.
		if (!rec || rec.isSidechain) return;
		const t = titleOf(rec);
		// Keep the best-ranked title seen; for equal rank, the later one (as applyRecord would).
		if (t && (!info.title || TITLE_RANK[t.source] >= TITLE_RANK[info.title.source])) info.title = t;
		if (!info.firstPrompt) info.firstPrompt = userPromptText(rec);
	};
	try {
		// Unfinished lines are kept as bytes and decoded only once complete, so a UTF-8 character
		// split across two chunks isn't corrupted.
		let pending = Buffer.alloc(0);
		const buf = Buffer.alloc(HEAD_CHUNK);
		// Past `maxBytes`, keep reading only to finish the line in progress (bounded by HEAD_OVERRUN):
		// the tail reader skips that line, so stopping mid-line would lose it from both sides.
		const hardLimit = maxBytes + HEAD_OVERRUN;
		// `info.scanned - pending.length` is where the unfinished line starts. A line starting exactly at
		// `maxBytes` is included too, in case the tail reader treated it as partial.
		while (info.scanned - pending.length <= maxBytes && info.scanned < hardLimit) {
			const { bytesRead } = await fh.read(buf, 0, Math.min(HEAD_CHUNK, hardLimit - info.scanned), info.scanned);
			if (bytesRead === 0) break;
			info.scanned += bytesRead;
			const data = pending.length ? Buffer.concat([pending, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
			let start = 0;
			let nl: number;
			while ((nl = data.indexOf(0x0a, start)) !== -1) {
				take(data.toString("utf8", start, nl));
				start = nl + 1;
			}
			pending = Buffer.from(data.subarray(start)); // copy: `buf` is reused
			if (info.firstPrompt && info.title) break;
		}
	} finally {
		await fh.close();
	}
	return info;
}

/**
 * Merge what `scanHead` found into a model built from the tail. The head's first prompt is truly the
 * first, so it replaces one taken from the tail. The head's title only applies if it outranks the
 * tail's: for equal rank the tail's is newer.
 */
export function mergeHead(model: SessionModel, head: HeadInfo): void {
	if (head.firstPrompt) model.firstPrompt = head.firstPrompt.slice(0, 200);
	const t = head.title;
	if (t && (!model.titleSource || TITLE_RANK[t.source] > TITLE_RANK[model.titleSource])) {
		model.title = t.title;
		model.titleSource = t.source;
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
		tasks: new Map(),
		pendingTaskEnds: new Map(),
		imageToolIds: [],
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

function ts(rec: Rec): number {
	const t = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
	return Number.isFinite(t) ? t : 0;
}

/**
 * Text the harness injects into user turns; not something the person typed. Its tags have a hyphen
 * or underscore in their name (`<command-name>`, `<local-command-stdout>`, `<system-reminder>`,
 * `<task-notification>`…), which HTML tags don't: a prompt that starts with `<div>` or `<App />` is kept.
 */
function isInjected(text: string): boolean {
	const t = text.trimStart();
	return /^<[A-Za-z][\w]*[-_][\w-]*[\s>/]/.test(t) || t.startsWith("[Request interrupted") || t.startsWith("Caveat:");
}

/** The text a person typed in a user record, or undefined (meta records, tool results only, injected text). */
export function userPromptText(rec: Rec): string | undefined {
	// A compaction summary is written by Claude Code, not typed.
	if (rec?.type !== "user" || rec.isMeta || rec.isCompactSummary) return undefined;
	const content = asRec(rec.message)?.content;
	let text = "";
	if (typeof content === "string") text = content;
	else if (Array.isArray(content)) {
		for (const block of content as Rec[]) {
			if (block?.type === "text" && typeof block.text === "string") text += (text ? "\n" : "") + block.text;
		}
	}
	return text && !isInjected(text) ? text : undefined;
}

/** A session title carried by a title record, with its source. */
export function titleOf(rec: Rec): { title: string; source: TitleSource } | undefined {
	const custom = rec?.type === "custom-title" && asText(rec.customTitle);
	if (custom) return { title: custom, source: "custom" };
	const ai = rec?.type === "ai-title" && asText(rec.aiTitle);
	if (ai) return { title: ai, source: "ai" };
	const summary = rec?.type === "summary" && asText(rec.summary);
	if (summary) return { title: summary, source: "summary" };
	return undefined;
}

/** Set the title unless the current one comes from a higher-ranked source (e.g. keep a rename over an AI title). */
export function setTitle(model: SessionModel, title: string, source: TitleSource): void {
	if (model.titleSource && TITLE_RANK[model.titleSource] > TITLE_RANK[source]) return;
	model.title = title;
	model.titleSource = source;
}

export function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block: unknown) => {
				const c = asRec(block);
				return c?.type === "text" ? scalar(c.text) : c?.type === "image" ? "[image]" : "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

function clip(s: string, n: number): string {
	return n > 0 && s.length > n ? s.slice(0, n) + "\n…" : s;
}

/** Record a background command started by `call`, or the end of one stopped with TaskStop. */
function applyTaskResult(model: SessionModel, call: ToolCall, extra: Rec, t: number) {
	const id = extra.backgroundTaskId;
	const path = extra.backgroundOutputPath;
	if (typeof id === "string" && id && typeof path === "string" && path) {
		call.taskId = id;
		if (!model.tasks.has(id)) {
			model.tasks.set(id, { id, toolId: call.id, agentId: call.agentId, outputPath: path, start: t || call.start });
			const early = model.pendingTaskEnds.get(id);
			if (early) {
				model.pendingTaskEnds.delete(id);
				endTask(model, id, early.t, early.status, early.summary);
			}
		}
		return;
	}
	if (call.name === "TaskStop" && typeof extra.task_id === "string") endTask(model, extra.task_id, t, "stopped");
}

function endTask(model: SessionModel, id: string, t: number, status?: string, summary?: string) {
	const task = model.tasks.get(id);
	if (!task) {
		// Keep it for a start that may still come (bounded: these are rare).
		if (!model.pendingTaskEnds.has(id) && model.pendingTaskEnds.size < 100) model.pendingTaskEnds.set(id, { t, status, summary });
		return;
	}
	if (task.end !== undefined) return;
	task.end = t || task.start;
	task.status = status;
	task.summary = summary;
	// Its call was kept past eviction only while the command ran: drop both if its event is gone.
	if (!model.events.some((e) => e.toolId === task.toolId)) {
		model.tools.delete(task.toolId);
		model.tasks.delete(id);
		model.evictedToolIds?.delete(task.toolId);
	}
}

/**
 * The starting call of background command `taskId` if it has ended and no other tool call (of
 * `forAgent`, if given) has started since: a screen that was showing it keeps it up to show how it ended.
 */
export function justEndedTaskCall(model: SessionModel, taskId: string, forAgent?: string): ToolCall | undefined {
	const task = model.tasks.get(taskId);
	if (!task || task.end === undefined || (forAgent && task.agentId !== forAgent)) return undefined;
	const end = task.end;
	const later = model.events.some((e) => e.toolId && e.toolId !== task.toolId && e.ts > end && (!forAgent || e.agentId === forAgent));
	return later ? undefined : model.tools.get(task.toolId);
}

function runningTask(model: SessionModel, call: ToolCall): boolean {
	const task = call.taskId ? model.tasks.get(call.taskId) : undefined;
	return !!task && task.end === undefined;
}

/** Parse a `<task-notification>` user record: Claude Code's report that a background task ended. */
export function taskNotification(content: unknown): { id: string; status?: string; summary?: string } | undefined {
	let text = "";
	if (typeof content === "string") text = content;
	else if (Array.isArray(content)) for (const b of content as Rec[]) if (b?.type === "text" && typeof b.text === "string") text += b.text;
	if (!text.includes("<task-notification>")) return undefined;
	const tag = (name: string) => text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
	const id = tag("task-id");
	return id ? { id, status: tag("status"), summary: tag("summary") } : undefined;
}

function touch(model: SessionModel, agent: Agent, t: number) {
	if (!t) return;
	if (!agent.firstActivity) agent.firstActivity = t;
	if (t > agent.lastActivity) agent.lastActivity = t;
	if (t > model.lastActivity) model.lastActivity = t;
}

/** Apply one transcript record to the session model. */
export function applyRecord(model: SessionModel, record: unknown, agentId: string = MAIN_AGENT): void {
	const rec = asRec(record);
	if (!rec) return;
	const agent = model.agents.get(agentId) ?? model.agents.get(MAIN_AGENT)!;
	const isMain = agentId === MAIN_AGENT;

	switch (rec.type) {
		case "ai-title":
		case "custom-title":
		case "summary": {
			const found = isMain ? titleOf(rec) : undefined;
			if (found) setTitle(model, found.title, found.source);
			return;
		}
		case "model":
			// The model in use, as soon as it is known (Codex's turn context): no conversational state changes.
			if (typeof rec.model === "string" && rec.model) {
				agent.model = rec.model;
				if (isMain) model.model = rec.model;
			}
			return;
		case "turn":
			// A turn opening or closing (Codex records, translated in data/codex.ts). A sub-agent thread
			// whose turn is over has finished, until it is given another.
			agent.turnOpen = rec.open === true;
			if (!isMain) agent.finished = !agent.turnOpen;
			touch(model, agent, ts(rec));
			return;
		case "cost-state":
			if (isMain && typeof rec.totalCostUSD === "number") model.costUSD = rec.totalCostUSD;
			return;
		case "queue-operation":
		case "attachment": {
			// A task that ends while the agent is busy is queued: "enqueue" is written when it ends,
			// then an attachment when the agent takes it. (When idle, it arrives as a user record.)
			const attachment = asRec(rec.attachment);
			const queued = rec.type === "queue-operation" ? (rec.operation === "enqueue" ? rec.content : undefined) : attachment?.type === "queued_command" ? attachment.prompt : undefined;
			const notice = taskNotification(queued);
			if (notice) endTask(model, notice.id, ts(rec), notice.status, notice.summary);
			// Sidechain records in the main file belong to older-style sub-agents.
			if (isMain && rec.type === "attachment" && !rec.isSidechain) planFromAttachment(model, attachment, ts(rec));
			return;
		}
		case "user":
		case "assistant":
			break;
		default:
			return;
	}

	// Sidechain records in the main file belong to older-style sub-agents; skip them here.
	if (isMain && rec.isSidechain) return;
	const t = ts(rec);
	const msg = asRec(rec.message) ?? {};
	if (isMain) {
		const cwd = asText(rec.cwd);
		const entrypoint = asText(rec.entrypoint);
		if (cwd) model.cwd = cwd;
		if (entrypoint) model.entrypoint = entrypoint;
	}

	if (rec.type === "user") {
		if (rec.isMeta) return;
		const content = msg.content;
		const promptText = userPromptText(rec) ?? "";
		const notice = taskNotification(content);
		if (notice) endTask(model, notice.id, t, notice.status, notice.summary);
		// `toolUseResult` describes the record's tool result; only trust it when there is exactly one.
		const results = Array.isArray(content) ? (content as Rec[]).filter((b) => b?.type === "tool_result").length : 0;
		const extra: Rec | undefined = results === 1 ? asRec(rec.toolUseResult) : undefined;
		if (Array.isArray(content)) {
			for (const block of content as Rec[]) {
				if (block?.type === "tool_result") {
					const call = model.tools.get(scalar(block.tool_use_id));
					if (call) {
						const firstResult = call.end === undefined;
						call.end = t || call.start;
						call.isError = !!block.is_error;
						// A spawn call's result is the sub-agent's final report: keep far more of it.
						const limit = isAgentTool(call.name) ? REPORT_CHARS : model.limits.resultChars;
						const text = resultText(block.content);
						call.result = clip(text, limit);
						// Runners print their summary last, which clipping can cut: look at the whole output.
						if (isShellTool(call.name)) call.tests = testSummary(text);
						const owner = model.agents.get(call.agentId);
						if (owner && firstResult && call.isError) owner.failedTools++;
						keepImage(model, call, block.content);
						const web = webInfo(call.name, extra, block.content);
						if (web) call.web = web;
						if (extra) applyTaskResult(model, call, extra, t);
						// A result without a timestamp counts from its call, like call.end: plan news at time 0 would be
						// rejected as older than the call's.
						if (isMain && call.name === "ExitPlanMode") planFromResult(model, extra, call.isError, call.end);
						// Only once: a re-read result mustn't apply an edit twice.
						else if (isMain && firstResult) planFromFileResult(model, call.name, call.input, call.isError, call.end);
						pruneEvicted(model, call);
					}
				}
			}
		}
		touch(model, agent, t);
		if (isMain) model.lastRole = "user";
		if (promptText) {
			if (isMain && !model.firstPrompt) model.firstPrompt = promptText.slice(0, 200);
			if (!isMain && agent.firstPrompt === undefined) agent.firstPrompt = clip(promptText, REPORT_CHARS);
			if (isMain) {
				model.lastPrompt = clip(promptText, model.limits.messageChars);
				model.saidSincePrompt = false;
			}
			pushEvent(model, { kind: "prompt", agentId, ts: t, text: clip(promptText, model.limits.messageChars) });
		}
		return;
	}

	// assistant
	const modelName = asText(msg.model);
	if (modelName && modelName !== "<synthetic>") {
		agent.model = modelName;
		if (isMain) model.model = modelName;
	}
	const usage = asRec(msg.usage);
	const msgId = scalar(msg.id);
	if (usage && msgId && !model.countedMessages.has(agentId + msgId)) {
		model.countedMessages.add(agentId + msgId);
		agent.outputTokens += finite(usage.output_tokens) ?? 0;
	}
	const window = finite(usage?.context_window);
	if (window && window > 0) agent.contextWindow = window;
	if (usage) {
		agent.contextTokens =
			(finite(usage.input_tokens) ?? 0) + (finite(usage.cache_read_input_tokens) ?? 0) + (finite(usage.cache_creation_input_tokens) ?? 0);
	}
	touch(model, agent, t);
	if (isMain) {
		model.lastRole = "assistant";
		model.lastStopReason = asText(msg.stop_reason) ?? null;
	}
	if (!Array.isArray(msg.content)) return;
	for (const block of msg.content as Rec[]) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
			const text = block.text.trim();
			if (isMain) {
				model.lastSay = text;
				model.saidSincePrompt = true;
			} else agent.lastSay = clip(text, REPORT_CHARS);
			pushEvent(model, { kind: "say", agentId, ts: t, text: clip(text, model.limits.messageChars) });
		} else if (block?.type === "tool_use" && scalar(block.id)) {
			const call: ToolCall = {
				id: scalar(block.id),
				agentId,
				name: scalar(block.name) || "tool",
				input: asRec(block.input) ?? {},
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
			if (isMain) planFromToolUse(model, call.name, call.input, t);
			pushEvent(model, { kind: "tool", agentId, ts: t, toolId: call.id });
		}
	}
}

/** Insert keeping events in timestamp order (sub-agent files are read after the main file). */
/** A call whose event can go: finished, not a sub-agent's spawn, and not a background command still running. */
function prunable(model: SessionModel, call: ToolCall): boolean {
	return call.end !== undefined && !isAgentTool(call.name) && !runningTask(model, call);
}

/**
 * Remove a call whose event was evicted while it was still pending, once it can go. (A sub-agent's
 * older events can be evicted as soon as they arrive, when newer ones of another thread came first.)
 */
function pruneEvicted(model: SessionModel, call: ToolCall): void {
	if (!model.evictedToolIds?.has(call.id) || !prunable(model, call)) return;
	model.evictedToolIds.delete(call.id);
	model.tools.delete(call.id);
	if (call.taskId) model.tasks.delete(call.taskId);
}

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
			// Keep pending calls, calls that spawned sub-agents, and calls whose background command still
			// runs (the shared screen shows its output); endTask removes the latter once it ends.
			if (call && prunable(model, call)) {
				model.tools.delete(d.toolId);
				if (call.taskId) model.tasks.delete(call.taskId); // a finished background command goes with its call
			} else if (call) {
				// Kept for now: pruned once it completes (see `pruneEvicted`).
				(model.evictedToolIds ??= new Set()).add(d.toolId);
			}
		}
	}
}

export function isShellTool(name: string): boolean {
	return name === "Bash" || name === "PowerShell";
}

export function isAgentTool(name: string): boolean {
	return name === "Agent" || name === "Task";
}

/** Sub-agent meta file (`agent-<id>.meta.json`). */
export interface SubagentMeta {
	agentType?: string;
	description?: string;
	/** A nickname the agent came with (Codex). */
	nickname?: string;
	toolUseId?: string;
	model?: string;
	finished?: boolean;
	/** The agent that started this one, when no spawn call says so (Codex sub-agent threads). */
	parentId?: string;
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
		if (meta.nickname) agent.nickname = meta.nickname;
		agent.spawnToolUseId = meta.toolUseId ?? agent.spawnToolUseId;
		if (meta.model) agent.model = agent.model ?? meta.model;
		if (meta.finished) agent.finished = true;
		if (meta.parentId) agent.parentId = meta.parentId;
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
