/**
 * Reading JSON from transcript files, whose shape is never guaranteed: every value is `unknown`
 * until it is checked, so a record that differs from what Claude Code or Codex usually write is
 * skipped rather than misread.
 */

/** A JSON object, its fields not checked yet. */
export type Rec = Record<string, unknown>;

/** `v` if it's a JSON object (not an array or null), else undefined. */
export function rec(v: unknown): Rec | undefined {
	return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined;
}

/** `v` if it's an array, else an empty one. */
export function list(v: unknown): unknown[] {
	return Array.isArray(v) ? (v as unknown[]) : [];
}

/** `v` if it's a string, else undefined. */
export function asText(v: unknown): string | undefined {
	return typeof v === "string" ? v : undefined;
}

/** `v` if it's a finite number, else undefined. */
export function finite(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** JSON.parse, typed as what it really returns. Throws as JSON.parse does. */
export function parseJson(s: string): unknown {
	return JSON.parse(s) as unknown;
}

/** `v` as text: a string as it is, a number or boolean written out, anything else "". */
export function scalar(v: unknown): string {
	if (typeof v === "string") return v;
	return typeof v === "number" || typeof v === "boolean" || typeof v === "bigint" ? String(v) : "";
}

/** An error's message, or the thrown value written out. */
export function errorText(e: unknown): string {
	return e instanceof Error ? e.message : scalar(e) || String(e);
}
