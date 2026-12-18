import { SessionModel, ToolCall, WebInfo, WebLink } from "./types";

type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Calls per session whose image data is kept; older ones drop it (images are often 0.5 MB each). */
export const IMAGES_KEPT = 4;
/** Largest image kept, in base64 characters (about 1.5 MB of image). */
export const MAX_IMAGE_CHARS = 2_000_000;
/** Most links kept from a web search. */
export const MAX_LINKS = 20;
/** Characters kept of a web search summary. */
export const SUMMARY_CHARS = 6000;

// SVG is left out on purpose: only plain raster formats are shown.
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Keep the first image of a tool result on its call, dropping image data from older calls. */
export function keepImage(model: SessionModel, call: ToolCall, content: unknown): void {
	if (!Array.isArray(content)) return;
	const block = (content as Rec[]).find((b) => b?.type === "image");
	if (!block) return;
	const src = block.source as Rec | undefined;
	const data = src?.type === "base64" && typeof src.data === "string" ? src.data : "";
	const mediaType = typeof src?.media_type === "string" ? src.media_type : "";
	call.image = undefined;
	if (!data || !IMAGE_TYPES.test(mediaType) || data.length % 4 !== 0 || !BASE64.test(data)) {
		call.imageNote = "The image isn't in a format that can be shown.";
		return;
	}
	if (data.length > MAX_IMAGE_CHARS) {
		call.imageNote = "The image is too large to show.";
		return;
	}
	call.image = { mediaType, data };
	call.imageNote = undefined;
	const ids = model.imageToolIds;
	const at = ids.indexOf(call.id);
	if (at >= 0) ids.splice(at, 1);
	ids.push(call.id);
	// Sub-agent transcripts are read after the main one, so arrival order isn't time order:
	// keep the ids sorted by when each result came, and drop the oldest.
	const when = (id: string) => {
		const c = id === call.id ? call : model.tools.get(id);
		return c?.end ?? c?.start ?? 0;
	};
	ids.sort((a, b) => when(a) - when(b));
	while (ids.length > IMAGES_KEPT) {
		const old = model.tools.get(ids.shift() as string);
		if (old?.image) {
			old.image = undefined;
			old.imageNote = `Only the newest ${IMAGES_KEPT} images are kept in memory.`;
		}
	}
}

/** A data URL for a kept image (its type and data were checked by keepImage). */
export function imageDataUrl(image: { mediaType: string; data: string }): string | undefined {
	if (!IMAGE_TYPES.test(image.mediaType)) return undefined;
	return `data:${image.mediaType};base64,${image.data}`;
}

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Only http(s) links are kept, so a result can't put a `javascript:` URL on screen. */
export function safeUrl(v: unknown): string | undefined {
	if (typeof v !== "string") return undefined;
	try {
		const u = new URL(v);
		return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
	} catch {
		return undefined;
	}
}

function addLinks(into: WebLink[], list: unknown) {
	if (!Array.isArray(list)) return;
	for (const l of list as Rec[]) {
		const url = safeUrl(l?.url);
		if (!url || into.length >= MAX_LINKS || into.some((x) => x.url === url)) continue;
		into.push({ url, title: typeof l.title === "string" && l.title.trim() ? l.title.trim() : url });
	}
}

function cleanSummary(s: string): string | undefined {
	const out = s
		.replace(/\n*REMINDER: You MUST include the sources above[^\n]*\s*$/, "")
		.trim();
	if (!out) return undefined;
	return out.length > SUMMARY_CHARS ? out.slice(0, SUMMARY_CHARS) + "…" : out;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Rec[])
		.map((c) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
		.filter(Boolean)
		.join("\n");
}

/** Parse WebSearch's result text: a header line, `Links: [...]` JSON lines, then the summary. */
export function webSearchFromText(text: string): WebInfo | undefined {
	const links: WebLink[] = [];
	const rest: string[] = [];
	for (const line of text.split("\n")) {
		if (/^Web search results for query: /.test(line)) continue;
		const m = /^Links: (\[.*\])\s*$/.exec(line);
		if (m) {
			try {
				addLinks(links, JSON.parse(m[1]));
				continue;
			} catch {
				// Not valid JSON (e.g. clipped): keep it as text.
			}
		}
		rest.push(line);
	}
	const summary = cleanSummary(rest.join("\n"));
	if (!links.length && !summary) return undefined;
	return { links, summary };
}

/**
 * Readable details of a WebFetch or WebSearch result, from the record's `toolUseResult` (`extra`)
 * when present, else from the result text.
 */
export function webInfo(name: string, extra: Rec | undefined, content: unknown): WebInfo | undefined {
	if (name === "WebFetch") {
		if (!extra) return undefined;
		const info: WebInfo = {
			code: num(extra.code),
			status: typeof extra.codeText === "string" ? extra.codeText : undefined,
			bytes: num(extra.bytes),
		};
		return info.code !== undefined || info.bytes !== undefined ? info : undefined;
	}
	if (name === "WebSearch") {
		if (extra && Array.isArray(extra.results)) {
			const links: WebLink[] = [];
			const texts: string[] = [];
			for (const r of extra.results as unknown[]) {
				if (typeof r === "string") texts.push(r);
				else if (r && typeof r === "object") addLinks(links, (r as Rec).content);
			}
			const summary = cleanSummary(texts.join("\n\n"));
			if (links.length || summary) return { links, summary };
		}
		return webSearchFromText(contentText(content));
	}
	return undefined;
}
