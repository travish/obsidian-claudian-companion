import type { App, TFile } from "obsidian";
import { normalizePath, parseYaml } from "obsidian";
import { noteSessionId } from "./buildRecap";

/**
 * Recap notes made since Obsidian started, by session: a save right after the first may come before
 * the metadata cache has read the new note's `session_id`, and must update it rather than add another.
 */
const made = new Map<string, TFile>();

/** Remember a recap note just made for `sessionId` (see `made`). */
export function rememberRecap(sessionId: string, file: TFile): void {
	made.set(sessionId, file);
}

/**
 * The note holding the session's recap, wherever it was moved: preferably one in the recap folder
 * (`folder`, as the setting gives it: "" is the vault's top folder, undefined none).
 *
 * Notes are found through the metadata cache, which can be out of date: just after Obsidian starts,
 * or for a note moved or edited outside Obsidian. When it knows none, the notes it has no entry for
 * and those in the recap folder are read. A note elsewhere whose entry is out of date is still missed.
 */
export async function findRecapNote(app: App, sessionId: string, folder: string | undefined): Promise<TFile | undefined> {
	const holds = async (f: TFile) => noteSessionId(await app.vault.cachedRead(f), parseYaml) === sessionId;
	// A note made since Obsidian started (wherever it was moved): the cache may not know its id yet,
	// so its frontmatter is read from the file. If its id was changed or removed since, it's forgotten.
	const recent = made.get(sessionId);
	if (recent) {
		if (app.vault.getAbstractFileByPath(recent.path) === recent && (await holds(recent))) return recent;
		made.delete(sessionId);
	}
	// The vault's top folder is "/" to Obsidian, "" in the setting.
	const dir = folder === undefined ? undefined : folder ? normalizePath(folder) : "/";
	const files = app.vault.getMarkdownFiles();
	// The cache can lag behind an edit: each candidate is checked against its frontmatter as written.
	const cached = files.filter((f) => app.metadataCache.getFileCache(f)?.frontmatter?.session_id === sessionId);
	const found: TFile[] = [];
	for (const f of cached) if (await holds(f)) found.push(f);
	if (!found.length) {
		// In the recap folder: its own notes, or anywhere below it (the top folder: its own notes only).
		const inRecapFolder = (f: TFile) => dir !== undefined && (dir === "/" ? f.parent?.path === "/" : f.path.startsWith(dir + "/"));
		for (const f of files) {
			if (cached.includes(f) || (app.metadataCache.getFileCache(f) && !inRecapFolder(f))) continue;
			if (await holds(f)) found.push(f);
		}
	}
	const inFolder = dir !== undefined ? found.find((f) => f.parent?.path === dir) : undefined;
	return inFolder ?? found[0];
}
