import { Indicators, SessionState } from "../data/types";
import { duration, tokens } from "../ui/format";
import { ContextUsage } from "../data/models";

export const BOARD_VIEW = "claudian-companion-board";
export const CALL_VIEW = "claudian-companion-call";
export const CLAUDIAN_VIEW = "claudian-view";

export function stateBadge(parent: HTMLElement, state: SessionState, label: string) {
	parent.createSpan({ cls: `cc-badge cc-state-${state}`, text: label });
}

export function renderIndicators(parent: HTMLElement, ind: Indicators, now: number) {
	const wrap = parent.createSpan({ cls: "cc-indicators" });
	if (ind.longTool)
		wrap.createSpan({
			text: "⏳",
			attr: { "aria-label": `${ind.longTool.name} running for ${duration(now - ind.longTool.start)}` },
		});
	if (ind.quiet) wrap.createSpan({ text: "💤", attr: { "aria-label": "Quiet for a while mid-turn" } });
	if (ind.failures) wrap.createSpan({ text: `✗${ind.failures}`, cls: "cc-fail", attr: { "aria-label": `${ind.failures} failed tool calls recently` } });
	if (ind.looping) wrap.createSpan({ text: "♻", attr: { "aria-label": "Repeating the same tool call" } });
}

/** Accessible description of a context gauge, e.g. "Context 42% full: 420k of 1M tokens". */
export function contextLabel(u: ContextUsage): string {
	return `Context ${u.percent}% full: ${tokens(u.tokens)} of ${tokens(u.window)} tokens` + (u.inferredLarge ? " (1M window inferred from usage)" : "");
}

/** A compact `ctx NN%` gauge with a thin bar, amber above 70% and red above 90%. */
export function renderContextGauge(parent: HTMLElement, u: ContextUsage): HTMLElement {
	const label = contextLabel(u);
	const g = parent.createSpan({ cls: `cc-ctx cc-ctx-${u.level}`, attr: { "aria-label": label, title: label } });
	g.createSpan({ cls: "cc-ctx-text", text: `ctx ${u.percent}%` });
	const bar = g.createSpan({ cls: "cc-ctx-bar", attr: { role: "meter", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(u.percent), "aria-label": label } });
	bar.createSpan({ cls: "cc-ctx-fill" }).style.width = `${u.percent}%`;
	return g;
}
