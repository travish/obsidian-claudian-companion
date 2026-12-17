import { Indicators, SessionState } from "../data/types";
import { duration } from "../ui/format";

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
