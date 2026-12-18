export const MAIN_AGENT = "main";

export interface Agent {
	id: string;
	/** Display name: lead name, or the sub-agent's description/type. */
	name: string;
	type?: string;
	isMain: boolean;
	/** Agent id of the parent (the agent whose tool call spawned it). */
	parentId?: string;
	/** tool_use id in the parent transcript that spawned this sub-agent. */
	spawnToolUseId?: string;
	model?: string;
	outputTokens: number;
	contextTokens: number;
	firstActivity: number;
	lastActivity: number;
	finished: boolean;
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

export interface SessionModel {
	limits: TextLimits;
	id: string;
	file: string;
	projectDir: string;
	cwd?: string;
	title?: string;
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
	/** message ids already counted for tokens (usage repeats across split records). */
	countedMessages: Set<string>;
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

export const STATE_LABEL: Record<SessionState, string> = {
	"needs-you": "Needs you",
	working: "Working",
	waiting: "Your turn",
	idle: "Idle",
	done: "Done",
};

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
