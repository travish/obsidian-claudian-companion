import type { ToolCall } from "../../data/types";
import { ScreenContext, ToolRenderer, clipLines, renderImage, renderResult, str } from "./common";
import { terminal } from "./terminal";
import { edit, multiEdit, read, search, todoWrite, write } from "./files";
import { webFetch, webSearch } from "./web";
import { browser, isBrowserTool } from "./browser";
import { exitPlanMode, renderQuestions } from "./question";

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
	AskUserQuestion: (el, call, ctx) => {
		if (!renderQuestions(el, call, ctx.answerIn)) fallback(el, call, ctx);
	},
	ExitPlanMode: exitPlanMode,
};

/** Unknown tools: their input as JSON, any image, then the result. */
const fallback: ToolRenderer = (el, call, ctx) => {
	const rest = { ...call.input };
	delete rest.file_path;
	delete rest.path;
	if (Object.keys(rest).length) el.createEl("pre", { cls: "cc-code", text: clipLines(JSON.stringify(rest, null, 2), 80) });
	if (!call.isError) renderImage(el, call, ctx);
	if (call.result !== "[image]" || !call.image) renderResult(el, call);
};

export function rendererFor(name: string): ToolRenderer {
	// Own properties only: names such as "toString" or "__proto__" must not hit Object.prototype.
	if (Object.prototype.hasOwnProperty.call(RENDERERS, name)) return RENDERERS[name];
	return isBrowserTool(name) ? browser : fallback;
}

/** The parts of a call that change what the screen draws (the view rebuilds when this changes). */
export function callKey(call: ToolCall): string {
	return `${call.id}:${call.end ?? "run"}:${call.image ? "img" : ""}:${call.imageNote ?? ""}`;
}

/** Draw a tool call on the shared screen. */
export function renderToolBody(el: HTMLElement, call: ToolCall, ctx: ScreenContext) {
	const i = call.input;
	const path = str(i.file_path || i.notebook_path || i.path);
	if (path) el.createDiv({ cls: "cc-screen-path" }).appendChild(ctx.link(path));
	rendererFor(call.name)(el, call, ctx);
}
