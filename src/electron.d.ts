/**
 * The part of Electron this plugin uses (the `electron` package isn't installed, for its size).
 * Obsidian provides the module when the plugin runs; esbuild leaves the import alone.
 */
declare module "electron" {
	interface CurrentWindow {
		isMinimized(): boolean;
		restore(): void;
		show(): void;
		focus(): void;
	}
	/** Set by Obsidian when it starts, from its bundled `@electron/remote`. Not guaranteed. */
	export const remote: { getCurrentWindow?: () => CurrentWindow | null | undefined } | undefined;
}
