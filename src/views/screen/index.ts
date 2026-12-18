import type { ToolCall } from "../../data/types";
import { ScreenContext, ToolRenderer, clipLines, renderImage, renderResult, str } from "./common";
import { terminal } from "./terminal";
import { edit, multiEdit, read, search, todoWrite, write } from "./files";
import { webFetch, webSearch } from "./web";
import { browser, isBrowserTool } from "./browser";

export type { ScreenContext } from "./common";
export { renderTestSummary } from "./terminal";

const RENDERERS: Record<string, ToolRenderer> = {
	Bash: terminal,
	PowerShell: terminal,
	Edit: edit,
	MultiEdit: multiEdit,
	Write: write,
	Read: read,
	TodoWrite: todoWrite,
	Grep: search,
	Glob: search,
	WebFetch: webFetch,
	WebSearch: webSearch,
};

/** Unknown tools: their input as JSON, any image, then the result. */
const fallback: ToolRenderer = (el, call, ctx) => {
	const rest = { ...call.input };
	delete rest.file_path;
	delete rest.path;
	if (Object.keys(rest).length) el.createEl("pre", { cls: "cc-code", text: clipLines(JSON.stringify(rest, null, 2), 80) });
	renderImage(el, call, ctx);
	if (call.result !== "[image]" || !call.image) renderResult(el, call);
};

export function rendererFor(name: string): ToolRenderer {
	return RENDERERS[name] ?? (isBrowserTool(name) ? browser : fallback);
}

/** Draw a tool call on the shared screen. */
export function renderToolBody(el: HTMLElement, call: ToolCall, ctx: ScreenContext) {
	const i = call.input;
	const path = str(i.file_path || i.notebook_path || i.path);
	if (path) el.createDiv({ cls: "cc-screen-path" }).appendChild(ctx.link(path));
	rendererFor(call.name)(el, call, ctx);
}
