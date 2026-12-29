/**
 * Where each session's recap note is, by session id, kept with the plugin's settings. With it, a
 * note moved within Obsidian is found again without going through the vault's files (#143).
 * Each change returns whether there was one, so it's saved only then.
 */
export class RecapPaths {
	private paths = new Map<string, string>();

	/** `saved` is what `toJSON` gave, read back from the plugin's data file (so it can be anything). */
	constructor(saved?: unknown) {
		if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
		for (const [id, path] of Object.entries(saved)) if (typeof path === "string" && path) this.paths.set(id, path);
	}

	get(sessionId: string): string | undefined {
		return this.paths.get(sessionId);
	}

	set(sessionId: string, path: string): boolean {
		if (this.paths.get(sessionId) === path) return false;
		this.paths.set(sessionId, path);
		return true;
	}

	/** A note or folder was renamed or moved. */
	moved(from: string, to: string): boolean {
		return this.update(from, (path) => to + path.slice(from.length));
	}

	/** A note or folder was deleted. */
	deleted(path: string): boolean {
		return this.update(path, () => undefined);
	}

	toJSON(): Record<string, string> {
		return Object.fromEntries(this.paths);
	}

	/** Change the path of the note at `at`, or of each one below it if it's a folder. */
	private update(at: string, change: (path: string) => string | undefined): boolean {
		let changed = false;
		for (const [id, path] of this.paths) {
			if (path !== at && !path.startsWith(at + "/")) continue;
			const next = change(path);
			if (next === undefined) this.paths.delete(id);
			else this.paths.set(id, next);
			changed = true;
		}
		return changed;
	}
}
