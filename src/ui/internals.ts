import type { App } from "obsidian";

/**
 * The few parts of Obsidian's undocumented API this plugin uses. None is guaranteed, so each is
 * optional here and checked before use.
 */
interface AppInternals {
	plugins?: { enabledPlugins?: Set<string> };
	commands?: { commands?: Record<string, unknown>; executeCommandById?(id: string): boolean };
	internalPlugins?: {
		getPluginById?(id: string): { instance?: { options?: { dateFormat?: unknown; timeFormat?: unknown } } } | null | undefined;
	};
}

export function appInternals(app: App): AppInternals {
	return app as unknown as AppInternals;
}

/** The Electron window calls used to bring Obsidian to the front. */
export interface ElectronWindow {
	isMinimized(): boolean;
	restore(): void;
	show(): void;
	focus(): void;
}

type Remote = { getCurrentWindow?: () => ElectronWindow | null | undefined } | undefined;

/** Electron's current window: Obsidian's bundled `@electron/remote`, falling back to the legacy `electron.remote`. */
export function currentWindow(): ElectronWindow | undefined {
	const loaders: (() => Remote)[] = [
		() => require("@electron/remote") as Remote,
		() => (require("electron") as { remote?: Remote } | undefined)?.remote,
	];
	for (const load of loaders) {
		try {
			const win = load()?.getCurrentWindow?.();
			if (win) return win;
		} catch {
			/* not available in this Obsidian version */
		}
	}
	return undefined;
}
