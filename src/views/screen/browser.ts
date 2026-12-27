import { safeUrl } from "../../data/toolResults";
import { t } from "../../i18n";
import { ToolRenderer, clipLines, externalLink, renderImage, str } from "./common";

/** Browser-automation tools: Claude in Chrome, the built-in browser, Playwright, Puppeteer. */
export function isBrowserTool(name: string): boolean {
	return /^mcp__.*(chrome|browser|playwright|puppeteer)/i.test(name) || /^browser_/i.test(name);
}

/** "mcp__claude-in-chrome__navigate" → "navigate"; "browser_take_screenshot" → "take screenshot". */
export function browserAction(name: string, input: Record<string, unknown>): string {
	const sep = name.lastIndexOf("__");
	const base = (sep < 0 ? name : name.slice(sep + 2)).replace(/^browser_/i, "").replace(/_/g, " ");
	const action = typeof input.action === "string" ? input.action.replace(/_/g, " ") : "";
	return action && action !== base ? `${base}: ${action}` : base;
}

/** Inputs shown as "key value" lines, in this order. */
const DETAILS = ["text", "value", "key", "element", "selector", "ref", "coordinate", "query"];

export const browser: ToolRenderer = (el, call, ctx) => {
	const i = call.input;
	el.createDiv({ cls: "cc-browser-action", text: browserAction(call.name, i) });
	const url = safeUrl(i.url);
	if (url) externalLink(el.createDiv({ cls: "cc-web-url" }), url);
	const shown = DETAILS.filter((k) => i[k] !== undefined && i[k] !== "");
	if (shown.length) {
		const dl = el.createDiv({ cls: "cc-browser-details" });
		for (const k of shown) {
			const row = dl.createDiv();
			row.createSpan({ cls: "cc-muted", text: `${k} ` });
			const v = i[k];
			row.createSpan({ text: Array.isArray(v) ? v.map((x) => str(x)).join(", ") : clipLines(str(v), 6) });
		}
	}
	const pictured = !call.isError && renderImage(el, call, ctx);
	// Screenshots usually come with a line of text; page reads with a lot.
	if (call.result && call.result !== "[image]") el.createEl("pre", { cls: "cc-result", text: clipLines(call.result, pictured ? 6 : 60) });
	else if (call.end === undefined) el.createDiv({ cls: "cc-muted", text: t("screen.running") });
};
