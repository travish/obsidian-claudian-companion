import { SessionView } from "../data/types";
import { t } from "../i18n";

export function relTime(ts: number, now = Date.now()): string {
	const s = Math.max(0, Math.round((now - ts) / 1000));
	if (s < 5) return t("time.justNow");
	if (s < 60) return t("time.secondsAgo", { n: s });
	const m = Math.round(s / 60);
	if (m < 60) return t("time.minutesAgo", { n: m });
	const h = Math.round(m / 60);
	if (h < 24) return t("time.hoursAgo", { n: h });
	return t("time.daysAgo", { n: Math.round(h / 24) });
}

export function duration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function tokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	// "1M", not "1.0M"; keep one decimal otherwise ("1.4M").
	return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** "512 B", "12 KB", "1.4 MB". */
export function bytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
	return `${(n / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
}

export function sessionTitle(v: SessionView): string {
	return v.model.title || v.model.firstPrompt?.split("\n")[0] || v.model.id.slice(0, 8);
}

/** Deterministic hue for an id, for avatar colours. */
export function hue(id: string): number {
	let h = 2166136261;
	for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
	return Math.abs(h) % 360;
}

/** One-line summary of a tool call, e.g. "Bash: npm test". */
export function toolSummary(name: string, input: Record<string, unknown>): string {
	const pick = (k: string) => (typeof input[k] === "string" ? input[k] : "");
	const arg =
		pick("description") && (name === "Bash" || name === "PowerShell")
			? pick("description")
			: pick("command") ||
				pick("file_path") ||
				pick("path") ||
				pick("pattern") ||
				pick("url") ||
				pick("query") ||
				pick("description") ||
				pick("prompt") ||
				pick("skill");
	const short = arg.split("\n")[0];
	return short ? `${name}: ${short.length > 80 ? short.slice(0, 80) + "…" : short}` : name;
}

export function sumTokens(v: SessionView): number {
	let n = 0;
	for (const a of v.model.agents.values()) n += a.outputTokens;
	return n;
}
