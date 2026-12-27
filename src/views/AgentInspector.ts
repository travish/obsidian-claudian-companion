import { App, Component, MarkdownRenderer, setIcon } from "obsidian";
import { agentDetails } from "../data/agentInfo";
import { Agent, SessionModel } from "../data/types";
import { duration, tokens, toolSummary } from "../ui/format";
import { contextUsage } from "../data/models";
import { contextLabel, renderContextGauge } from "./shared";
import { t } from "../i18n";

export interface InspectorHost {
	app: App;
	/** Owner for rendered Markdown (child components are cleaned up with it). */
	component: Component;
	leadName(): string;
	/** What a sub-agent is called on the call (its description, type or nickname, #17). */
	agentName(model: SessionModel, agent: Agent): string;
	/** Per-model context window overrides from settings. */
	contextOverrides(): Map<string, number>;
	/** Show a tool call on the shared screen. */
	showTool(toolId: string): void;
	close(): void;
}

type Section = "brief" | "report";

/** Cheap content hash (FNV-1a), so a changed brief/report of the same length still triggers a rebuild. */
function hash(s: string | undefined): string {
	if (s === undefined) return "-";
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
	return `${s.length}:${(h >>> 0).toString(36)}`;
}

/** Detail panel for one agent in the live call view (issue #2). */
export class AgentInspector {
	private key = "";
	/** Sections the person opened or closed, so polling doesn't reset them. */
	private openSections = new Set<Section>(["report"]);
	private durationEl?: HTMLElement;
	/** Markdown children of the current render, unloaded on the next one. */
	private md?: Component;

	constructor(private el: HTMLElement, private host: InspectorHost) {
		el.addClass("cc-inspector");
		el.hide();
	}

	/** Move keyboard focus into the panel (its close button). */
	focus() {
		this.el.querySelector<HTMLElement>(".cc-inspector-close")?.focus();
	}

	clear() {
		this.el.empty();
		this.el.hide();
		this.key = "";
		this.unloadMarkdown();
	}

	render(model: SessionModel, agentId: string, now: number, leadActive = false) {
		const d = agentDetails(model, agentId, now, leadActive);
		if (!d) return this.clear();
		const a = d.agent;
		const spawn = a.spawnToolUseId ? model.tools.get(a.spawnToolUseId) : undefined;
		const shownName = a.isMain ? this.host.leadName() : this.host.agentName(model, a);
		// Everything displayed except the ticking duration (updated in place below).
		const key = [
			model.id, a.id, a.name, a.type, a.model, a.finished, a.outputTokens, a.contextTokens, a.failedTools, d.startedAt,
			d.running, d.running ? "" : d.durationMs, spawn?.end, hash(d.brief), hash(d.report), shownName, [...this.host.contextOverrides()].join(";"),
			d.tools.map((t) => `${t.name}:${t.count}`).join(","),
			// Recent calls that are still in memory, with their status, so evicted or finished calls update.
			d.recent.map((c) => `${c.id}:${c.end ?? ""}:${c.isError ? 1 : 0}`).join(","),
		].join("|");
		// Rebuild only when something changed, so open sections, scroll and text selection survive polling.
		if (key === this.key) {
			if (d.running && this.durationEl && d.durationMs !== undefined) this.durationEl.setText(duration(d.durationMs));
			return;
		}
		this.key = key;
		this.unloadMarkdown();
		this.md = this.host.component.addChild(new Component());
		const el = this.el;
		el.empty();
		el.show();

		const head = el.createDiv({ cls: "cc-inspector-head" });
		head.createSpan({ cls: "cc-inspector-title", text: shownName, attr: shownName !== a.name ? { title: a.name } : {} });
		if (a.type && a.type !== shownName) head.createSpan({ cls: "cc-muted", text: a.type });
		head.createSpan({ cls: d.running ? "cc-badge cc-state-working" : "cc-badge cc-state-done", text: a.isMain ? t("inspector.lead") : d.running ? t("inspector.working") : t("inspector.finished") });
		const close = head.createEl("button", { cls: "clickable-icon cc-inspector-close", attr: { "aria-label": t("call.closeInspector") } });
		setIcon(close, "x");
		close.onclick = () => this.host.close();

		// A nickname or type hides the task description: show it under the name.
		if (!a.isMain && shownName !== a.name) el.createDiv({ cls: "cc-muted cc-inspector-desc", text: a.name });

		const stats = el.createDiv({ cls: "cc-inspector-stats" });
		const stat = (label: string, value: string) => {
			const s = stats.createDiv({ cls: "cc-inspector-stat" });
			s.createDiv({ cls: "cc-muted", text: label });
			return s.createDiv({ text: value });
		};
		stat(t("inspector.model"), (a.model ?? t("inspector.unknown")).replace(/^claude-/, ""));
		stat(t("inspector.started"), d.startedAt ? new Date(d.startedAt).toLocaleTimeString() : "—");
		this.durationEl = stat(d.running ? t("inspector.runningFor") : t("inspector.duration"), d.durationMs !== undefined ? duration(d.durationMs) : "—");
		stat(t("inspector.outputTokens"), tokens(a.outputTokens));
		const ctx = contextUsage(a.contextTokens, a.model, this.host.contextOverrides(), a.contextWindow);
		const ctxEl = stat(t("inspector.context"), ctx ? t("inspector.contextOf", { used: tokens(ctx.tokens), window: tokens(ctx.window) }) : "—");
		if (ctx) {
			ctxEl.setAttr("aria-label", contextLabel(ctx));
			renderContextGauge(ctxEl.createDiv(), ctx);
		}

		this.section("brief", d.briefLabel, d.brief, a.isMain ? t("inspector.noPrompt") : t("inspector.noBrief"));
		this.section("report", d.reportLabel, d.report, a.isMain ? t("inspector.nothingSaid") : d.running ? t("inspector.stillWorking") : t("inspector.noReport"));

		const toolsEl = el.createDiv({ cls: "cc-inspector-block" });
		const th = toolsEl.createDiv({ cls: "cc-inspector-label" });
		th.setText(t("inspector.toolsUsed", { n: d.totalTools }));
		if (d.failedTools) th.createSpan({ cls: "cc-fail", text: t("inspector.toolsFailed", { n: d.failedTools }) });
		if (d.tools.length) {
			const chips = toolsEl.createDiv({ cls: "cc-inspector-chips" });
			for (const t of d.tools) chips.createSpan({ cls: "cc-chip", text: `${t.name} ${t.count}` });
		} else toolsEl.createDiv({ cls: "cc-muted", text: t("inspector.noTools") });

		if (d.recent.length) {
			const recentEl = el.createDiv({ cls: "cc-inspector-block" });
			recentEl.createDiv({ cls: "cc-inspector-label", text: t("inspector.recent") });
			const list = recentEl.createDiv({ cls: "cc-inspector-recent" });
			for (const c of d.recent) {
				const status = c.isError ? t("inspector.statusFailed") : c.end === undefined ? t("inspector.statusRunning") : t("inspector.statusDone");
				const summary = toolSummary(c.name, c.input);
				const row = list.createEl("button", {
					cls: "cc-recent-call" + (c.isError ? " is-error" : c.end === undefined ? " is-running" : ""),
					// Distinct accessible name per call: what it is, its status, and what clicking does.
					attr: { "aria-label": c.end !== undefined ? t("inspector.callLabelTimed", { summary, status, time: duration(c.end - c.start) }) : t("inspector.callLabel", { summary, status }) },
				});
				row.createSpan({ cls: "cc-recent-icon", text: c.isError ? "✗" : c.end === undefined ? "⏳" : "✓" });
				row.createSpan({ cls: "cc-recent-text", text: summary });
				if (c.end !== undefined) row.createSpan({ cls: "cc-muted", text: duration(c.end - c.start) });
				row.onclick = () => this.host.showTool(c.id);
			}
		}
	}

	private section(id: Section, label: string, text: string | undefined, empty: string) {
		const det = this.el.createEl("details", { cls: "cc-inspector-block cc-inspector-section" });
		det.open = this.openSections.has(id);
		const summary = det.createEl("summary", { cls: "cc-inspector-label" });
		summary.setText(label);
		if (text) summary.createSpan({ cls: "cc-muted", text: t("inspector.chars", { n: text.length.toLocaleString() }) });
		det.addEventListener("toggle", () => {
			if (det.open) this.openSections.add(id);
			else this.openSections.delete(id);
		});
		const body = det.createDiv({ cls: "cc-inspector-md" });
		if (text) void MarkdownRenderer.render(this.host.app, text, body, "", this.md ?? this.host.component);
		else body.createDiv({ cls: "cc-muted", text: empty });
	}

	private unloadMarkdown() {
		if (this.md) this.host.component.removeChild(this.md);
		this.md = undefined;
	}
}
