import { safeUrl } from "../../data/toolResults";
import { t } from "../../i18n";
import { ToolRenderer, clipLines, externalLink, renderResult, str } from "./common";
import { bytes } from "../../ui/format";

export const webFetch: ToolRenderer = (el, call) => {
	const url = safeUrl(call.input.url);
	const head = el.createDiv({ cls: "cc-web-url" });
	if (url) externalLink(head, url);
	else head.setText(str(call.input.url));
	if (call.input.prompt) el.createDiv({ cls: "cc-muted cc-web-prompt", text: t("screen.asked", { prompt: str(call.input.prompt) }) });
	const web = call.web;
	if (web && (web.code !== undefined || web.bytes !== undefined)) {
		const parts: string[] = [];
		if (web.code !== undefined) parts.push(`${web.code}${web.status ? " " + web.status : ""}`);
		if (web.bytes) parts.push(bytes(web.bytes));
		el.createDiv({ cls: "cc-web-status" + (web.code !== undefined && web.code >= 400 ? " is-error" : ""), text: parts.join(" · ") });
	}
	if (call.result) el.createDiv({ cls: "cc-web-text", text: clipLines(call.result, 80) });
	else renderResult(el, call);
};

export const webSearch: ToolRenderer = (el, call) => {
	el.createDiv({ cls: "cc-web-query", text: t("screen.search", { query: str(call.input.query) }) });
	const web = call.web;
	if (!web) return renderResult(el, call);
	if (web.links?.length) {
		const list = el.createEl("ul", { cls: "cc-web-links" });
		for (const l of web.links) {
			const li = list.createEl("li");
			externalLink(li, l.url, l.title);
			let host = "";
			try {
				host = new URL(l.url).hostname;
			} catch {
				// safeUrl already parsed it
			}
			if (host && host !== l.title) li.createSpan({ cls: "cc-muted", text: ` · ${host}` });
		}
	}
	if (web.summary) el.createDiv({ cls: "cc-web-text", text: clipLines(web.summary, 80) });
};
