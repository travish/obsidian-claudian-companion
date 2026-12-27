import { ToolRenderer, clipLines, diffBlock, isImagePath, renderImage, renderResult, str } from "./common";
import { t } from "../../i18n";

export const edit: ToolRenderer = (el, call) => {
	diffBlock(el, str(call.input.old_string), str(call.input.new_string));
	renderResult(el, call);
};

export const multiEdit: ToolRenderer = (el, call) => {
	const edits = Array.isArray(call.input.edits) ? (call.input.edits as Record<string, unknown>[]) : [];
	for (const e of edits) diffBlock(el, str(e.old_string), str(e.new_string));
	renderResult(el, call);
};

export const write: ToolRenderer = (el, call) => {
	const pre = el.createEl("pre", { cls: "cc-diff" });
	for (const l of clipLines(str(call.input.content)).split("\n")) pre.createDiv({ cls: "cc-add", text: "+ " + l });
	renderResult(el, call);
};

export const read: ToolRenderer = (el, call, ctx) => {
	const path = str(call.input.file_path);
	// A failed Read shows its error, even for an image file that exists in the vault.
	const pictured = !call.isError && (call.image || call.imageNote || isImagePath(path)) && renderImage(el, call, ctx, path);
	// Leave out the "[image]" placeholder once the image itself is shown, but keep any other text.
	const text = pictured ? (call.result ?? "").split("\n").filter((l) => l !== "[image]").join("\n").trim() : call.result;
	if (text) el.createEl("pre", { cls: pictured ? "cc-result" : "cc-code", text: clipLines(text, 60) });
	else if (call.end === undefined) el.createDiv({ cls: "cc-muted", text: t("screen.running") });
};

export const todoWrite: ToolRenderer = (el, call) => {
	const list = el.createEl("ul", { cls: "cc-todos" });
	for (const t of (Array.isArray(call.input.todos) ? call.input.todos : []) as Record<string, unknown>[]) {
		const status = str(t.status);
		list.createEl("li", {
			cls: `cc-todo-${status}`,
			text: `${status === "completed" ? "☑" : status === "in_progress" ? "▶" : "☐"} ${str(t.content || t.subject)}`,
		});
	}
};

export const search: ToolRenderer = (el, call) => {
	el.createDiv({ cls: "cc-cmd", text: `${call.name} ${str(call.input.pattern)}` });
	renderResult(el, call);
};
