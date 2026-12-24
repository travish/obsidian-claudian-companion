/**
 * Context windows by model, for the context gauge (#4).
 *
 * Source: the Claude models overview (platform.claude.com/docs/en/models/overview), December 2026.
 * Every current model has a 1M-token window; older ones have 200K. Unknown models get the
 * smaller default, and `contextUsage` switches to 1M once an agent's context exceeds it, which
 * also covers 1M-context variants of 200K models. Settings can override any model.
 */

export const DEFAULT_WINDOW = 200_000;
export const LARGE_WINDOW = 1_000_000;

/** Gauge colours: warn above this share of the window, danger above the next. */
export const WARN_AT = 0.7;
export const DANGER_AT = 0.9;

/** First match wins, so more specific patterns come first. Matched against `normalizeModel()`. */
const WINDOWS: [RegExp, number][] = [
	// 1M: the 5.x families, and Opus 4.6+ / Sonnet 4.6.
	[/^claude-(fable|mythos)-/, LARGE_WINDOW],
	[/^claude-(opus|sonnet|haiku)-5\b/, LARGE_WINDOW],
	[/^claude-opus-4-[6-9]\b/, LARGE_WINDOW],
	[/^claude-sonnet-4-[6-9]\b/, LARGE_WINDOW],
	// 200K: Opus 4.5 and earlier, Sonnet 4.5 and earlier, Haiku 4.5, and the 3.x models.
	[/^claude-(opus|sonnet|haiku)-4\b/, DEFAULT_WINDOW],
	[/^claude-3/, DEFAULT_WINDOW],
];

/**
 * Reduce a model id to its Claude API form: lower case, without a provider prefix
 * (`global.anthropic.`, `us.anthropic.`), a Vertex `@date` or a Bedrock `-v1:0` suffix, or an
 * API snapshot date (`-20251101`), so `claude-opus-4-5 = 1m` also applies to its dated snapshots.
 * A Claude Code `[1m]` suffix is kept; `contextWindow` reads it.
 */
export function normalizeModel(id: string): string {
	return id
		.trim()
		.toLowerCase()
		.replace(/^(?:[a-z]+\.)?anthropic\./, "")
		.replace(/@[\w-]+$/, "")
		.replace(/-v\d+(?::\d+)?$/, "")
		.replace(/-\d{8}(?=$|\[)/, "");
}

/** Parse "200k", "1m", "1,000,000" or "500000" into tokens; undefined if it isn't a positive number. */
export function parseTokens(text: string): number | undefined {
	const m = text.trim().toLowerCase().replace(/[,_\s]/g, "").match(/^(\d+(?:\.\d+)?)([km]?)$/);
	if (!m) return undefined;
	const n = Math.round(parseFloat(m[1]) * (m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1));
	return n > 0 ? n : undefined;
}

export interface ParsedOverrides {
	windows: Map<string, number>;
	/** 1-based numbers of lines that couldn't be read, for the settings description. */
	badLines: number[];
}

/**
 * Parse the settings text: one `model = tokens` per line, e.g. `claude-opus-4-5 = 1m`.
 * Blank lines and lines starting with `#` are ignored. Model ids are normalized.
 */
export function parseOverrides(text: string): ParsedOverrides {
	const windows = new Map<string, number>();
	const badLines: number[] = [];
	text.split(/\r?\n/).forEach((raw, i) => {
		const line = raw.trim();
		if (!line || line.startsWith("#")) return;
		// Prefer "="; a ":" separator is taken from the end, since Bedrock ids contain one ("…-v1:0").
		const eq = line.includes("=") ? line.indexOf("=") : line.lastIndexOf(":");
		const model = eq > 0 ? normalizeModel(line.slice(0, eq)) : "";
		const tokens = eq > 0 ? parseTokens(line.slice(eq + 1)) : undefined;
		if (model && tokens) windows.set(model, tokens);
		else badLines.push(i + 1);
	});
	return { windows, badLines };
}

let cache: { text: string; parsed: ParsedOverrides } | undefined;
/** `parseOverrides`, cached for the last text (views call this on every refresh). */
export function overridesFrom(text: string): Map<string, number> {
	if (cache?.text !== text) cache = { text, parsed: parseOverrides(text) };
	return cache.parsed.windows;
}

/** The context window for a model id, from the overrides, then the table, else the default. */
export function contextWindow(model: string | undefined, overrides?: Map<string, number>): number {
	if (!model) return DEFAULT_WINDOW;
	const id = normalizeModel(model);
	const override = overrides?.get(id);
	if (override) return override;
	if (id.endsWith("[1m]")) return LARGE_WINDOW;
	for (const [re, window] of WINDOWS) if (re.test(id)) return window;
	return DEFAULT_WINDOW;
}

export type ContextLevel = "ok" | "warn" | "danger";

export interface ContextUsage {
	tokens: number;
	window: number;
	/** Share of the window used, 0–1 (can exceed 1 only with an override smaller than the usage). */
	ratio: number;
	/** Whole percent for display, capped at 100. */
	percent: number;
	level: ContextLevel;
	/** True when the window was raised to 1M because usage exceeded the looked-up window. */
	inferredLarge: boolean;
}

export function contextUsage(tokens: number, model: string | undefined, overrides?: Map<string, number>, stated?: number): ContextUsage | undefined {
	if (!tokens || tokens <= 0) return undefined;
	// An override wins, then the window the transcript states (Codex), then the guess from the model name.
	const overridden = (!!model && !!overrides?.has(normalizeModel(model))) || (!!stated && stated > 0);
	let window = model && overrides?.has(normalizeModel(model)) ? contextWindow(model, overrides) : stated && stated > 0 ? stated : contextWindow(model, overrides);
	let inferredLarge = false;
	// More context than the window allows means a larger window is in use (e.g. a 1M variant).
	// An explicit override is trusted as-is.
	if (!overridden && tokens > window && window < LARGE_WINDOW) {
		window = LARGE_WINDOW;
		inferredLarge = true;
	}
	const ratio = tokens / window;
	return {
		tokens,
		window,
		ratio,
		percent: Math.min(100, Math.round(ratio * 100)),
		level: ratio > DANGER_AT ? "danger" : ratio > WARN_AT ? "warn" : "ok",
		inferredLarge,
	};
}
