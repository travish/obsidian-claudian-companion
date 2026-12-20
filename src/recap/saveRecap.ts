import { App, FuzzySuggestModal, Notice, TFile, TFolder, moment, normalizePath } from "obsidian";
import type ClaudianCompanionPlugin from "../main";
import { occupiedPaths, safeFileName, uniqueNotePath, vaultFolder } from "../data/plan";
import { ReplayPlayer, ReplayTooLarge, buildTimeline, loadSessionSource } from "../data/replay";
import { SessionView, STATE_LABEL } from "../data/types";
import { sessionTitle } from "../ui/format";
import { collectRecap, fillTemplate, guard, mergeRecap, noteSessionId, recapMarkdown, recapProperties, vaultLinker } from "./buildRecap";

/**
 * Recap notes made since Obsidian started, by session: a save right after the first may come before
 * the metadata cache has read the new note's `session_id`, and must update it rather than add another.
 */
const made = new Map<string, TFile>();

/** Sessions whose recap is being written: a second save of the same one is ignored. */
const saving = new Set<string>();

/**
 * New notes are made one at a time: two sessions saved at once mustn't both pick the same free
 * name (or both create the folder) between listing the folder and creating the note.
 */
let creating: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
	const run = creating.then(task, task);
	creating = run.catch(() => undefined);
	return run;
}

/**
 * Write a session's recap to a note and open it. A note that already has the session's
 * `session_id` is updated in place: its recap part and properties change, the rest is kept.
 */
export async function saveRecap(plugin: ClaudianCompanionPlugin, sessionId: string): Promise<void> {
	const v = plugin.store.get(sessionId);
	if (!v) {
		new Notice("That session isn't on the board any more.");
		return;
	}
	if (saving.has(sessionId)) return;
	saving.add(sessionId);
	const app = plugin.app;
	try {
		const m = v.model;
		const timeline = buildTimeline(await loadSessionSource(m));
		if (!timeline.entries.length) {
			new Notice("There's nothing to recap in this session yet.");
			return;
		}
		const s = plugin.settings;
		const model = new ReplayPlayer(timeline, {
			id: m.id,
			provider: m.provider,
			file: m.file,
			projectDir: m.projectDir,
			limits: { messageChars: s.storedMessageChars, resultChars: s.storedResultChars },
			leadName: s.leadName,
		}).seek(timeline.duration);
		const title = sessionTitle(v);
		const data = collectRecap(timeline.entries, model, title);
		// Only files Obsidian has (not hidden folders, nor files deleted since) are linked.
		const links = vaultLinker(plugin.vaultPath, (rel) => app.vault.getAbstractFileByPath(normalizePath(rel)) instanceof TFile);
		const block = recapMarkdown(data, links);
		const props = recapProperties(data, links);

		const existing = await findRecapNote(app, sessionId, vaultFolder(s.recapFolder));
		let file: TFile;
		if (existing) {
			await app.vault.process(existing, (text) => mergeRecap(text, block));
			file = existing;
		} else {
			const created = await oneAtATime(() => createRecapNote(plugin, title, sessionId, block));
			if (!created) return;
			file = created;
			made.set(sessionId, created);
		}
		await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => Object.assign(fm, props));
		new Notice(existing ? `Recap updated: ${file.path}` : `Recap saved to ${file.path}`);
		await app.workspace.getLeaf("tab").openFile(file);
	} catch (e) {
		new Notice(
			e instanceof ReplayTooLarge ? `Couldn't write the recap: ${e.message}.` : `Couldn't write the recap: ${(e as Error).message}`,
		);
	} finally {
		saving.delete(sessionId);
	}
}

/** The note holding the session's recap, wherever it was moved: preferably one in the recap folder. */
async function findRecapNote(app: App, sessionId: string, folder: string | undefined): Promise<TFile | undefined> {
	// A note made since Obsidian started (wherever it was moved): the cache may not know its id yet,
	// so its frontmatter is read from the file. If its id was changed or removed since, it's forgotten.
	const recent = made.get(sessionId);
	if (recent) {
		if (app.vault.getAbstractFileByPath(recent.path) === recent && noteSessionId(await app.vault.cachedRead(recent)) === sessionId) return recent;
		made.delete(sessionId);
	}
	// The cache can lag behind an edit: each candidate is checked against its frontmatter as written.
	const cached = app.vault.getMarkdownFiles().filter((f) => app.metadataCache.getFileCache(f)?.frontmatter?.session_id === sessionId);
	const found: TFile[] = [];
	for (const f of cached) if (noteSessionId(await app.vault.cachedRead(f)) === sessionId) found.push(f);
	// The vault's top folder is "/" to Obsidian, "" in the setting.
	const dir = folder === undefined ? undefined : folder ? normalizePath(folder) : "/";
	const inFolder = dir !== undefined ? found.find((f) => f.parent?.path === dir) : undefined;
	return inFolder ?? found[0];
}

/**
 * A new note in the recap folder, from the recap template when one is set.
 *
 * Templater (when on) makes the note from the template alone, and the recap goes in afterwards: so
 * only the template's own commands run, never text from the transcript. The recap is made inert
 * too (see `guard`), in case Templater's "trigger on new file creation" processes the note.
 */
async function createRecapNote(plugin: ClaudianCompanionPlugin, title: string, sessionId: string, block: string): Promise<TFile | undefined> {
	const app = plugin.app;
	const s = plugin.settings;
	const setting = vaultFolder(s.recapFolder);
	if (setting === undefined) {
		new Notice("Couldn't write the recap: the recap folder setting must be a folder inside the vault.");
		return undefined;
	}
	const folder = setting && normalizePath(setting);
	const adapter = app.vault.adapter;
	if (folder && !(await adapter.exists(folder))) {
		try {
			await app.vault.createFolder(folder);
		} catch (e) {
			if (!(await adapter.exists(folder))) throw e; // made by someone else meanwhile: fine
		}
	}
	// Ask the disk, not the vault index: it also sees hidden folders, and names that differ only in case.
	const freePath = async () => {
		const taken = occupiedPaths(await adapter.list(folder || "/"));
		return uniqueNotePath(folder, safeFileName(title, 80, "Recap"), (p) => taken.has(p.toLowerCase()));
	};
	const baseName = (path: string) => path.replace(/^.*\//, "").replace(/\.md$/, "");

	const templateSetting = s.recapTemplate.trim();
	const template = templateSetting ? templateFile(app, templateSetting) : undefined;
	if (templateSetting && !template) new Notice(`Recap template "${templateSetting}" not found: writing the recap without it.`);
	const formats = coreTemplateFormats(app);
	const values = (name: string) => (key: string, format?: string) => {
		// The name comes from the session's title: made inert like the rest of the transcript's text.
		if (key === "title") return guard(name);
		if (key === "session_id") return sessionId;
		if (key === "date") return moment().format(format ?? formats.date);
		if (key === "time") return moment().format(format ?? formats.time);
		return undefined;
	};

	const templater = templaterOf(app);
	if (template && templater) {
		const parent = folder ? app.vault.getAbstractFileByPath(folder) : app.vault.getRoot();
		try {
			const made: unknown = await templater.create_new_note_from_template(template, parent instanceof TFolder ? parent : undefined, baseName(await freePath()), false);
			if (made instanceof TFile) {
				await app.vault.process(made, (text) => fillTemplate(text, values(made.basename), block));
				return made;
			}
		} catch (e) {
			new Notice(`Templater couldn't make the recap from its template: ${(e as Error).message}. Writing it without Templater.`);
		}
	}

	const templateText = template ? await app.vault.read(template) : undefined;
	// Another plugin or a sync can still take the name first: list again and retry.
	for (let attempt = 1; ; attempt++) {
		const path = await freePath();
		const content = templateText !== undefined ? fillTemplate(templateText, values(baseName(path)), block) : block + "\n";
		try {
			return await app.vault.create(path, content);
		} catch (e) {
			if (attempt < 3 && (await adapter.exists(path))) continue;
			throw e;
		}
	}
}

/** The template note: a vault path, with or without `.md`, or a link text Obsidian can resolve. */
function templateFile(app: App, setting: string): TFile | undefined {
	const path = normalizePath(setting);
	const direct = app.vault.getAbstractFileByPath(path) ?? app.vault.getAbstractFileByPath(`${path}.md`);
	if (direct instanceof TFile) return direct;
	return app.metadataCache.getFirstLinkpathDest(setting.replace(/\.md$/i, ""), "") ?? undefined;
}

/** The date and time formats set for core Templates, or its defaults. */
function coreTemplateFormats(app: App): { date: string; time: string } {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const options = (app as any).internalPlugins?.getPluginById?.("templates")?.instance?.options;
	return { date: options?.dateFormat || "YYYY-MM-DD", time: options?.timeFormat || "HH:mm" };
}

/** Templater's engine, when Templater is installed and enabled. */
function templaterOf(app: App): { create_new_note_from_template: (...a: unknown[]) => Promise<unknown> } | undefined {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const templater = (app as any).plugins?.plugins?.["templater-obsidian"]?.templater;
	return typeof templater?.create_new_note_from_template === "function" ? templater : undefined;
}

/** Pick a session to recap: the one the call view shows first, then the board's order. */
export class RecapSessionModal extends FuzzySuggestModal<SessionView> {
	constructor(
		private plugin: ClaudianCompanionPlugin,
		private first?: string,
	) {
		super(plugin.app);
		this.setPlaceholder("Save a recap of which session?");
	}

	getItems(): SessionView[] {
		const all = this.plugin.store.sessions();
		const shown = all.find((v) => v.model.id === this.first);
		return shown ? [shown, ...all.filter((v) => v !== shown)] : all;
	}

	getItemText(v: SessionView): string {
		return `${sessionTitle(v)} · ${STATE_LABEL[v.state]}`;
	}

	onChooseItem(v: SessionView): void {
		void saveRecap(this.plugin, v.model.id);
	}
}
