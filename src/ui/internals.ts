import { remote } from "electron";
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

/**
 * Bring the Obsidian window to the front, restoring it if minimized (window.focus() alone doesn't on
 * Windows). Obsidian sets `electron.remote` when it starts; without it, window.focus() has to do.
 */
export function focusWindow(): void {
	try {
		const win = remote?.getCurrentWindow?.();
		if (win) {
			if (win.isMinimized()) win.restore();
			win.show();
			win.focus();
			return;
		}
	} catch {
		/* not available */
	}
	window.focus();
}
