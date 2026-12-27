import type { ToolCall } from "../../data/types";
import { t } from "../../i18n";
import { imageDataUrl } from "../../data/toolResults";

export const SCREEN_MAX_LINES = 400;

/** What renderers need from the view. */
export interface ScreenContext {
	/** A clickable link for a file path (vault files open in Obsidian). */
	link(path: string): HTMLElement;
	/** A resource URL for an image file inside the vault, or undefined. */
	vaultImage(path: string): string | undefined;
	/** Where you answer the session's questions ("Claudian", "the terminal"), when known and live. */
	answerIn?: string;
	/** Set when the call started a background command; its output is filled in by the view. */
	background?: { running: boolean };
}

/** Draws one kind of tool call on the shared screen. */
export type ToolRenderer = (el: HTMLElement, call: ToolCall, ctx: ScreenContext) => void;

export function str(v: unknown): string {
	return typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v, null, 2);
}

export function clipLines(s: string, n = SCREEN_MAX_LINES): string {
	const lines = s.split("\n");
	return lines.length > n ? lines.slice(0, n).join("\n") + `\n… ${lines.length - n} more lines` : s;
}

export function diffBlock(parent: HTMLElement, oldText: string, newText: string) {
	const pre = parent.createEl("pre", { cls: "cc-diff" });
	for (const l of clipLines(oldText, SCREEN_MAX_LINES / 2).split("\n")) pre.createDiv({ cls: "cc-del", text: "- " + l });
	for (const l of clipLines(newText, SCREEN_MAX_LINES / 2).split("\n")) pre.createDiv({ cls: "cc-add", text: "+ " + l });
}

/** The call's result text, or "running…" while it has none. */
export function renderResult(el: HTMLElement, call: ToolCall, lines = 80) {
	if (call.result) el.createEl("pre", { cls: "cc-result", text: clipLines(call.result, lines) });
	else if (call.end === undefined) el.createDiv({ cls: "cc-muted", text: t("screen.running") });
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

export function isImagePath(path: string): boolean {
	return IMAGE_FILE.test(path);
}

/**
 * Show the call's image: a vault file through Obsidian (no copy kept in memory), else the image
 * data from the tool result. Returns whether anything was drawn.
 */
export function renderImage(el: HTMLElement, call: ToolCall, ctx: ScreenContext, path?: string): boolean {
	const fromVault = path && isImagePath(path) ? ctx.vaultImage(path) : undefined;
	const src = fromVault ?? (call.image ? imageDataUrl(call.image) : undefined);
	if (src) {
		const name = path ? path.replace(/^.*[\\/]/, "") : "";
		el.createEl("img", { cls: "cc-screen-image", attr: { src, alt: name ? t("screen.image", { name }) : t("screen.imageFromResult") } });
		return true;
	}
	if (call.imageNote) {
		el.createDiv({ cls: "cc-muted", text: call.imageNote });
		return true;
	}
	return false;
}

/** An external link that opens in the browser. `url` must already be checked (see safeUrl). */
export function externalLink(parent: HTMLElement, url: string, text = url): HTMLAnchorElement {
	return parent.createEl("a", { cls: "external-link", text, href: url, attr: { target: "_blank", rel: "noopener noreferrer" } });
}
