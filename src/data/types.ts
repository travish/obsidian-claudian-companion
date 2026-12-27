import type { TestSummary } from "./testSummary";
import { t } from "../i18n";
import type { SubagentMeta } from "./transcript";
export const MAIN_AGENT = "main";

export interface Agent {
	id: string;
	/** Display name: lead name, or the sub-agent's description/type. */
	name: string;
	type?: string;
	/** A nickname the agent came with (Codex gives sub-agents one), used when nicknames are shown. */
	nickname?: string;
	isMain: boolean;
	/** Agent id of the parent (the agent whose tool call spawned it). */
	parentId?: string;
	/** tool_use id in the parent transcript that spawned this sub-agent. */
	spawnToolUseId?: string;
	model?: string;
	outputTokens: number;
	contextTokens: number;
	/**
	 * The agent's turn is under way (Codex says when one starts and ends; see data/codex.ts). Its
	 * commands are written only once done, so without this a long command would look like a pause.
	 */
	turnOpen?: boolean;
	/** Context window the agent's transcript states (Codex does), used before any guess from the model name. */
	contextWindow?: number;
	firstActivity: number;
	lastActivity: number;
	finished: boolean;
	/** Tool calls made by this agent, by tool name (Agent/Task spawns included). */
	toolCounts: Record<string, number>;
	/** Tool calls by this agent that returned an error. */
	failedTools: number;
	/** Ids of this agent's most recent tool calls, oldest first (see RECENT_TOOLS). */
	recentToolIds: string[];
	/** Sub-agents: first prompt in their own transcript (their brief), kept up to REPORT_CHARS. */
	firstPrompt?: string;
	/** Sub-agents: last text they said (their report once finished), kept up to REPORT_CHARS. */
	lastSay?: string;
}

export interface ToolCall {
	id: string;
	agentId: string;
	name: string;
	input: Record<string, unknown>;
	start: number;
	end?: number;
	result?: string;
	isError?: boolean;
	/** Set when the call started a background command (see BackgroundTask). */
	taskId?: string;
	/** First image in the result (screenshots, image Reads); kept for the newest few calls only (see IMAGES_KEPT). */
	image?: ToolImage;
	/** Why the result's image isn't shown (too large, unsupported, no longer kept). */
	imageNote?: string;
	/** WebFetch/WebSearch details from the tool result. */
	web?: WebInfo;
	/** Shell calls: pass/fail counts when the output came from a known test runner. */
	tests?: TestSummary;
}

export interface ToolImage {
	mediaType: string;
	/** Base64 data. */
	data: string;
}

export interface WebLink {
	title: string;
	url: string;
}

export interface WebInfo {
	/** WebFetch: HTTP status code and text. */
	code?: number;
	status?: string;
	/** WebFetch: size of the fetched page. */
	bytes?: number;
	/** WebSearch: result links. */
	links?: WebLink[];
	/** WebSearch: the summary written from the results. */
	summary?: string;
}

/**
 * A command Claude Code runs in the background (`run_in_background`, or a foreground command moved
 * there after its timeout). Its tool call ends at once; the output goes to `outputPath` until a
 * task notification (or a TaskStop call) reports the end.
 */
export interface BackgroundTask {
	id: string;
	toolId: string;
	agentId: string;
	outputPath: string;
	start: number;
	end?: number;
	/** From the notification: completed, failed, killed…; "stopped" for TaskStop. */
	status?: string;
	summary?: string;
}

export type EventKind = "prompt" | "say" | "tool";

export interface SessionEvent {
	kind: EventKind;
	agentId: string;
	ts: number;
	text?: string;
	toolId?: string;
}

/** How much text is kept per record when transcripts are read (0 = no limit). */
export interface TextLimits {
	messageChars: number;
	resultChars: number;
}

export const DEFAULT_TEXT_LIMITS: TextLimits = { messageChars: 2000, resultChars: 6000 };

/** custom-title (a rename) > ai-title > summary > live status name. */
export type TitleSource = "custom" | "ai" | "summary" | "live";
export const TITLE_RANK: Record<TitleSource, number> = { live: 0, summary: 1, ai: 2, custom: 3 };

/** A thread of a Codex session: the main one (agent "main") or a sub-agent's. */
export interface CodexThread {
	agentId: string;
	path: string;
	zst: boolean;
	cwd?: string;
	/** Sub-agents: when they were started (records before that are their parent's history). */
	born?: number;
	type?: string;
	name?: string;
	nickname?: string;
	parentId?: string;
}

/** The records the demo session (data/demo.ts) has played so far, for replay and recaps. */
export interface DemoTranscript {
	main: unknown[];
	subs: { agentId: string; meta?: SubagentMeta; records: unknown[] }[];
}

/** Which agent wrote the session: Claude Code (also through Claudian) or Codex. */
export type Provider = "claude" | "codex";

export interface SessionModel {
	limits: TextLimits;
	id: string;
	/** Claude Code when unset. */
	provider?: Provider;
	/** Calls kept although their events were evicted (they were pending): pruned once they complete. */
	evictedToolIds?: Set<string>;
	/** Codex sessions: the files of the session's threads, the main one first (for replay and recaps). */
	codexThreads?: CodexThread[];
	/** The demo session (#14): its records, which no file holds. */
	demo?: DemoTranscript;
	file: string;
	projectDir: string;
	cwd?: string;
	title?: string;
	/** Where `title` came from; a higher-ranked source isn't overwritten by a lower one (see TITLE_RANK). */
	titleSource?: TitleSource;
	firstPrompt?: string;
	entrypoint?: string;
	model?: string;
	costUSD?: number;
	agents: Map<string, Agent>;
	tools: Map<string, ToolCall>;
	events: SessionEvent[];
	lastActivity: number;
	/** Role of the last main-agent user/assistant record. */
	lastRole?: "user" | "assistant";
	/** stop_reason of the last main-agent assistant record. */
	lastStopReason?: string | null;
	/** Last text said by the main agent. */
	lastSay?: string;
	/**
	 * False once the person typed a prompt after `lastSay`: a question in it has been answered, even if
	 * the turn that follows ends without a new answer (an interrupted Codex turn).
	 */
	saidSincePrompt?: boolean;
	/** Last prompt the person typed (clipped to the message limit). */
	lastPrompt?: string;
	/** message ids already counted for tokens (usage repeats across split records). */
	countedMessages: Set<string>;
	/** Every tool_use id applied so far, kept even after the call itself is evicted, to ignore replays. */
	seenToolIds: Set<string>;
	/** Background commands by task id. */
	tasks: Map<string, BackgroundTask>;
	/**
	 * Ends seen before their task's start: the main transcript is applied before sub-agent ones, so a
	 * parent's TaskStop or notification can precede the sub-agent record that started the task.
	 */
	pendingTaskEnds: Map<string, { t: number; status?: string; summary?: string }>;
	/** Ids of calls holding an image, oldest first (see IMAGES_KEPT). */
	imageToolIds: string[];
	/** The main agent's plan, as far as the transcript shows it (see data/plan.ts). */
	plan?: SessionPlan;
}

/** A plan from plan mode. The plan file, when there is one, is newer than `text`. */
export interface SessionPlan {
	/** Plan text: ExitPlanMode's input or result, a plan file reference, or a Write to the plan file. */
	text?: string;
	/** The plan file the transcript names. */
	path?: string;
	/** When the transcript last showed the plan or a change to it. */
	t: number;
	/** ExitPlanMode was accepted. */
	approved?: boolean;
}

/** Contents of ~/.claude/sessions/<pid>.json, for live CLI sessions. */
export interface LiveStatus {
	pid?: number;
	sessionId: string;
	cwd?: string;
	name?: string;
	status?: string;
	updatedAt?: number;
	entrypoint?: string;
}

export type SessionState = "needs-you" | "working" | "waiting" | "idle" | "done";

export const STATE_ORDER: SessionState[] = ["needs-you", "working", "waiting", "idle", "done"];

/** A state's name, in the current language. */
export function stateLabel(state: SessionState): string {
	return t(`state.${state}`);
}

export interface Indicators {
	/** A tool has been running for more than a minute. */
	longTool?: ToolCall;
	/** No activity for a while mid-turn. */
	quiet: boolean;
	/** Failed tool calls among recent ones. */
	failures: number;
	/** Same tool + input repeated 3+ times recently. */
	looping: boolean;
}

export interface SessionView {
	model: SessionModel;
	state: SessionState;
	/** Why the session needs you, when `state` is `needs-you`. */
	reason?: string;
	indicators: Indicators;
	live?: LiveStatus;
	currentTool?: ToolCall;
}
