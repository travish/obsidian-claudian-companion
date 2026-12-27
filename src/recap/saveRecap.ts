import { App, FuzzySuggestModal, Notice, TFile, moment as obsidianMoment, normalizePath } from "obsidian";
import type momentFn from "moment";
import type ClaudianCompanionPlugin from "../main";
import { occupiedPaths, safeFileName, uniqueNotePath, vaultFolder } from "../data/plan";
import { ReplayPlayer, ReplayTooLarge, buildTimeline, loadSessionSource } from "../data/replay";
import { SessionView, STATE_LABEL } from "../data/types";
import { sessionTitle } from "../ui/format";
import { collectRecap, fillTemplate, guard, mergeRecap, recapMarkdown, recapProperties, vaultLinker } from "./buildRecap";
import { findRecapNote, rememberRecap } from "./findRecap";
import { appInternals } from "../ui/internals";

/** Obsidian's moment. It is typed as a namespace import, which TypeScript 7 doesn't let you call. */
const moment = obsidianMoment as unknown as typeof momentFn;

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
			entrypoint: m.provider === "codex" ? m.entrypoint : undefined,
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
			rememberRecap(sessionId, created);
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

/**
 * A new note in the recap folder, from the recap template when one is set. The plugin fills the
 * template's fields itself; other plugins' template commands are left as they are. The recap is
 * still made inert (see `guard`), in case a plugin processes new notes.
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
	const options = appInternals(app).internalPlugins?.getPluginById?.("templates")?.instance?.options;
	const format = (v: unknown, fallback: string) => (typeof v === "string" && v ? v : fallback);
	return { date: format(options?.dateFormat, "YYYY-MM-DD"), time: format(options?.timeFormat, "HH:mm") };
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
