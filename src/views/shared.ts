import { Indicators, Provider, SessionState } from "../data/types";
import { duration, tokens } from "../ui/format";
import { ContextUsage } from "../data/models";
import { SessionSource, sourceLabel } from "../data/source";
import { t, tn } from "../i18n";

export const BOARD_VIEW = "claudian-companion-board";
export const CALL_VIEW = "claudian-companion-call";
export const CLAUDIAN_VIEW = "claudian-view";

export function stateBadge(parent: HTMLElement, state: SessionState, label: string) {
	parent.createSpan({ cls: `cc-badge cc-state-${state}`, text: label });
}

export const PROVIDER_LABEL: Record<Provider, string> = { claude: "Claude", codex: "Codex" };

/** Where a session runs (Claudian or a terminal), when that is known. */
export function sourceBadge(parent: HTMLElement, source: SessionSource | undefined) {
	if (!source) return;
	parent.createSpan({ cls: `cc-source cc-source-${source}`, text: sourceLabel(source), attr: { "aria-label": source === "claudian" ? t("source.runsInClaudian") : t("source.runsInTerminal") } });
}

/** Which agent a session is from (Claude Code or Codex). */
export function providerBadge(parent: HTMLElement, provider: Provider | undefined) {
	const p = provider ?? "claude";
	parent.createSpan({ cls: `cc-provider cc-provider-${p}`, text: PROVIDER_LABEL[p], attr: { "aria-label": t("provider.session", { provider: PROVIDER_LABEL[p] }) } });
}

export function renderIndicators(parent: HTMLElement, ind: Indicators, now: number) {
	const wrap = parent.createSpan({ cls: "cc-indicators" });
	if (ind.longTool)
		wrap.createSpan({
			text: "⏳",
			attr: { "aria-label": t("indicator.longTool", { tool: ind.longTool.name, time: duration(now - ind.longTool.start) }) },
		});
	if (ind.quiet) wrap.createSpan({ text: "💤", attr: { "aria-label": t("indicator.quiet") } });
	if (ind.failures) wrap.createSpan({ text: `✗${ind.failures}`, cls: "cc-fail", attr: { "aria-label": tn("indicator.failures", ind.failures) } });
	if (ind.looping) wrap.createSpan({ text: "♻", attr: { "aria-label": t("indicator.looping") } });
}

/** Accessible description of a context gauge, e.g. "Context 42% full: 420k of 1M tokens". */
export function contextLabel(u: ContextUsage): string {
	return t("context.label", { percent: u.percent, used: tokens(u.tokens), window: tokens(u.window) }) + (u.inferredLarge ? t("context.inferred") : "");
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
