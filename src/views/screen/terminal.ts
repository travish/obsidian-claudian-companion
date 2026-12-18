import { TestSummary, testSummaryText } from "../../data/testSummary";
import { ToolRenderer, clipLines, str } from "./common";

/** Fill a test summary line (or empty it when there is none). */
export function renderTestSummary(el: HTMLElement, s: TestSummary | undefined) {
	el.empty();
	el.toggleClass("is-fail", !!s && s.failed > 0);
	el.toggleClass("is-pass", !!s && s.failed === 0);
	if (s) el.setText(`${s.failed ? "✗" : "✓"} ${testSummaryText(s)}`);
}

export const terminal: ToolRenderer = (el, call, ctx) => {
	const i = call.input;
	const summary = el.createDiv({ cls: "cc-test-summary", attr: { role: "status" } });
	if (!ctx.background) renderTestSummary(summary, call.tests);
	const term = el.createEl("pre", { cls: "cc-terminal" });
	if (i.description) term.createDiv({ cls: "cc-muted", text: `# ${str(i.description)}` });
	term.createDiv({ cls: "cc-cmd", text: (call.name === "PowerShell" ? "PS> " : "$ ") + str(i.command) });
	if (ctx.background) {
		term.createDiv({ cls: "cc-task-output", attr: { "aria-live": "off", tabindex: "0", "aria-label": "Command output" } });
		if (ctx.background.running) term.createDiv({ cls: "cc-cursor", text: "▌" });
	} else if (call.result !== undefined) term.createDiv({ text: clipLines(call.result) });
	else term.createDiv({ cls: "cc-cursor", text: "▌" });
};
