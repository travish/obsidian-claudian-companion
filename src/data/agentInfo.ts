import { Agent, SessionModel, ToolCall } from "./types";
import { t } from "../i18n";

/** What the inspector shows about one agent. Pure, so it can be unit-tested. */
export interface AgentDetails {
	agent: Agent;
	/** The task the agent was given: the spawn call's prompt, or the person's latest prompt for the lead. */
	brief?: string;
	briefLabel: string;
	/** What it reported: the spawn call's result, or the lead's last message. */
	report?: string;
	reportLabel: string;
	/** True while a sub-agent's spawn call has no result yet. */
	running: boolean;
	startedAt?: number;
	/** Milliseconds from first to last activity, or to `now` while running. */
	durationMs?: number;
	/** Tool name and count, most used first. */
	tools: { name: string; count: number }[];
	totalTools: number;
	failedTools: number;
	/** Most recent tool calls still in memory, newest first. */
	recent: ToolCall[];
}

/**
 * @param leadActive whether the session is currently working (or waiting on you mid-turn); the
 *   lead has no spawn call to tell, so the caller passes the session state.
 */
export function agentDetails(model: SessionModel, agentId: string, now: number, leadActive = false): AgentDetails | undefined {
	const agent = model.agents.get(agentId);
	if (!agent) return undefined;
	const spawn = agent.spawnToolUseId ? model.tools.get(agent.spawnToolUseId) : undefined;

	let brief: string | undefined;
	let report: string | undefined;
	let running: boolean;
	if (agent.isMain) {
		brief = model.lastPrompt;
		report = model.lastSay;
		running = leadActive;
	} else {
		// Prefer the spawn call in the parent transcript; fall back to the sub-agent's own transcript,
		// since the spawn call may be outside what was read of a very large parent transcript.
		const prompt = spawn?.input.prompt;
		brief = typeof prompt === "string" ? prompt : agent.firstPrompt;
		running = !agent.finished;
		report = spawn?.end !== undefined ? spawn.result : running ? undefined : agent.lastSay;
	}

	const tools = Object.entries(agent.toolCounts)
		.map(([name, count]) => ({ name, count }))
		.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
	const recent = agent.recentToolIds
		.map((id) => model.tools.get(id))
		.filter((c): c is ToolCall => !!c)
		.reverse();

	const startedAt = agent.firstActivity || spawn?.start || undefined;
	const endAt = running ? now : agent.lastActivity;
	return {
		agent,
		brief,
		briefLabel: agent.isMain ? t("inspector.latestPrompt") : t("inspector.brief"),
		report,
		reportLabel: agent.isMain ? t("inspector.lastMessage") : t("inspector.report"),
		running,
		startedAt,
		durationMs: startedAt && endAt >= startedAt ? endAt - startedAt : undefined,
		tools,
		totalTools: tools.reduce((n, tool) => n + tool.count, 0),
		failedTools: agent.failedTools,
		recent,
	};
}
