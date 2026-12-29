import type { App } from "obsidian";
import { TFile, TFolder, normalizePath, parseYaml } from "obsidian";
import { noteSessionId } from "./buildRecap";

/**
 * The note holding the session's recap: the one at `known` (see `RecapPaths`), else one in the
 * recap folder (`folder`, as the setting gives it: "" is the vault's top folder, undefined none).
 * The rest of the vault is never listed (#143), so a note moved out of the recap folder while the
 * plugin wasn't running is missed.
 *
 * Each candidate is checked against its frontmatter as written: the note at `known` may have
 * changed, and the metadata cache can be out of date. When the cache names none in the recap
 * folder, the notes there are read.
 */
export async function findRecapNote(app: App, sessionId: string, folder: string | undefined, known?: string): Promise<TFile | undefined> {
	const holds = async (f: TFile) => noteSessionId(await app.vault.cachedRead(f), parseYaml) === sessionId;
	const remembered = known ? app.vault.getAbstractFileByPath(known) : null;
	if (remembered instanceof TFile && (await holds(remembered))) return remembered;

	const files = recapFolderNotes(app, folder);
	const cached = files.filter((f) => app.metadataCache.getFileCache(f)?.frontmatter?.session_id === sessionId);
	for (const f of cached) if (await holds(f)) return f;
	for (const f of files) if (!cached.includes(f) && (await holds(f))) return f;
	return undefined;
}

/** The recap folder's notes, its own before those below it. Of the vault's top folder, its own only. */
function recapFolderNotes(app: App, folder: string | undefined): TFile[] {
	if (folder === undefined) return [];
	const top = folder ? app.vault.getFolderByPath(normalizePath(folder)) : app.vault.getRoot();
	const notes: TFile[] = [];
	const folders = top ? [top] : [];
	for (const dir of folders) {
		for (const f of dir.children) {
			if (f instanceof TFile && f.extension === "md") notes.push(f);
			else if (f instanceof TFolder && folder) folders.push(f);
		}
	}
	return notes;
}
