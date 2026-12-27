import { Provider } from "./types";
import { t } from "../i18n";

/** Where a session runs: in Claudian, or in a terminal. */
export type SessionSource = "claudian" | "terminal";

/** Where a session runs, in the current language. */
export function sourceLabel(source: SessionSource): string {
	return source === "claudian" ? t("source.claudian") : t("source.terminal");
}

/**
 * Where a session runs, from what its transcript says started it (`entrypoint`), or undefined when
 * that isn't known.
 *
 * - Claude: Claudian runs Claude Code through the Agent SDK, which writes `sdk-ts` (as other SDK apps
 *   do); the terminal writes `cli`.
 * - Codex: the thread's `originator`, the client's name: `claudian` for Claudian; `codex_cli_rs`
 *   and `codex_exec` for the terminal. Codex's desktop app and editor extensions aren't either.
 */
export function sessionSource(provider: Provider | undefined, entrypoint: string | undefined): SessionSource | undefined {
	const e = entrypoint?.trim().toLowerCase();
	if (!e) return undefined;
	if (provider === "codex") {
		if (e === "claudian") return "claudian";
		if (e === "codex_cli_rs" || e === "codex_exec") return "terminal";
		return undefined;
	}
	if (e === "sdk-ts") return "claudian";
	if (e === "cli") return "terminal";
	return undefined;
}
