import { describe, expect, it } from "vitest";
import { App, TAbstractFile, TFile, TFolder } from "obsidian";
import { findRecapNote } from "../src/recap/findRecap";
import { RecapPaths } from "../src/recap/recapPaths";

interface Note {
	text: string;
	/** What the metadata cache says the note's session id is; missing: no id, or no entry yet. */
	cached?: string;
}

/** A vault of notes by path, with what the cache knows of each, and a record of the notes read. */
function vault(notes: Record<string, Note>) {
	const make = <T extends TAbstractFile>(type: new () => T, path: string) =>
		Object.assign(new type(), { path, name: path.replace(/^.*\//, "") });
	const all = new Map<string, TAbstractFile>([["/", make(TFolder, "/")]]);
	const folder = (path: string): TFolder => {
		const known = all.get(path);
		if (known instanceof TFolder) return known;
		return add(make(TFolder, path));
	};
	const add = <T extends TAbstractFile>(f: T): T => {
		f.parent = folder(f.path.includes("/") ? f.path.replace(/\/[^/]*$/, "") : "/");
		f.parent.children.push(f);
		all.set(f.path, f);
		return f;
	};
	for (const path of Object.keys(notes)) add(make(TFile, path));
	const read: string[] = [];
	const refuse = () => {
		throw new Error("lists the whole vault");
	};
	const app = {
		vault: {
			getMarkdownFiles: refuse,
			getFiles: refuse,
			getAllLoadedFiles: refuse,
			getRoot: () => all.get("/"),
			getFolderByPath: (p: string) => (all.get(p) instanceof TFolder ? all.get(p) : null),
			getAbstractFileByPath: (p: string) => all.get(p) ?? null,
			cachedRead: async (f: TFile) => (read.push(f.path), notes[f.path].text),
		},
		metadataCache: {
			getFileCache: (f: TFile) => (notes[f.path].cached ? { frontmatter: { session_id: notes[f.path].cached } } : null),
		},
	} as unknown as App;
	return { app, read };
}

const recap = (id: string) => `---\nsession_id: ${id}\n---\n\n## Recap\n`;
const find = async (app: App, id: string, folder: string | undefined, known?: string) => (await findRecapNote(app, id, folder, known))?.path;

describe("findRecapNote (#143)", () => {
	it("finds the note at its remembered path, wherever it is, and reads no other", async () => {
		const { app, read } = vault({ "Moved/A.md": { text: recap("s1") }, "Recaps/B.md": { text: recap("s1"), cached: "s1" } });
		expect(await find(app, "s1", "Recaps", "Moved/A.md")).toBe("Moved/A.md");
		expect(read).toEqual(["Moved/A.md"]);
	});

	it("looks in the recap folder when the remembered note is gone or holds another session", async () => {
		const { app } = vault({ "Moved/A.md": { text: recap("s2") }, "Recaps/B.md": { text: recap("s1") } });
		expect(await find(app, "s1", "Recaps", "Gone.md")).toBe("Recaps/B.md");
		expect(await find(app, "s1", "Recaps", "Moved/A.md")).toBe("Recaps/B.md");
		expect(await find(app, "s1", "Recaps", "Moved")).toBe("Recaps/B.md");
	});

	it("reads only the note the cache names, checked against the file", async () => {
		const { app, read } = vault({
			"Recaps/A.md": { text: "x" },
			"Recaps/B.md": { text: recap("s1"), cached: "s1" },
			// The cache is behind: the id was removed from this note since.
			"Recaps/C.md": { text: "No id now", cached: "s2" },
		});
		expect(await find(app, "s1", "Recaps")).toBe("Recaps/B.md");
		expect(read).toEqual(["Recaps/B.md"]);
		expect(await find(app, "s2", "Recaps")).toBeUndefined();
	});

	it("finds a note below the recap folder that the cache doesn't know, and only reads notes there", async () => {
		const { app, read } = vault({
			"Recaps/Old/A.md": { text: recap("s1") },
			"Recaps/image.png": { text: "" },
			"Recaps 2/B.md": { text: recap("s2"), cached: "s2" },
			"Other.md": { text: recap("s2"), cached: "s2" },
		});
		expect(await find(app, "s1", "Recaps")).toBe("Recaps/Old/A.md");
		expect(await find(app, "s2", "Recaps")).toBeUndefined();
		expect(read).toEqual(["Recaps/Old/A.md", "Recaps/Old/A.md"]);
	});

	it("prefers a note directly in the recap folder", async () => {
		const { app } = vault({ "Recaps/Old/A.md": { text: recap("s1"), cached: "s1" }, "Recaps/B.md": { text: recap("s1"), cached: "s1" } });
		expect(await find(app, "s1", "Recaps")).toBe("Recaps/B.md");
	});

	it("in the top folder, looks only at its own notes", async () => {
		const { app, read } = vault({ "Deep/B.md": { text: recap("s1"), cached: "s1" }, "A.md": { text: recap("s1") } });
		expect(await find(app, "s1", "")).toBe("A.md");
		expect(read).toEqual(["A.md"]);
	});

	it("finds nothing without a recap folder", async () => {
		const { app } = vault({ "A.md": { text: recap("s1"), cached: "s1" } });
		expect(await find(app, "s1", undefined)).toBeUndefined();
		expect(await find(app, "s1", "Recaps")).toBeUndefined();
	});
});

describe("RecapPaths (#143)", () => {
	it("says whether anything changed, so it's only saved then", () => {
		const paths = new RecapPaths();
		expect(paths.set("s1", "Recaps/A.md")).toBe(true);
		expect(paths.set("s1", "Recaps/A.md")).toBe(false);
		expect(paths.moved("Other.md", "Else.md")).toBe(false);
		expect(paths.deleted("Other.md")).toBe(false);
	});

	it("follows a renamed note, and the notes in a renamed folder", () => {
		const paths = new RecapPaths({ s1: "Recaps/A.md", s2: "Recaps/Old/B.md", s3: "Recaps 2/C.md" });
		expect(paths.moved("Recaps/A.md", "Moved/A2.md")).toBe(true);
		expect(paths.moved("Recaps", "Archive/Recaps")).toBe(true);
		// Obsidian reports the notes in a renamed folder too.
		expect(paths.moved("Recaps/Old/B.md", "Archive/Recaps/Old/B.md")).toBe(false);
		expect(paths.toJSON()).toEqual({ s1: "Moved/A2.md", s2: "Archive/Recaps/Old/B.md", s3: "Recaps 2/C.md" });
	});

	it("forgets a deleted note, and the notes in a deleted folder", () => {
		const paths = new RecapPaths({ s1: "Recaps/A.md", s2: "Recaps/Old/B.md", s3: "Recaps 2/C.md" });
		expect(paths.deleted("Recaps")).toBe(true);
		expect(paths.toJSON()).toEqual({ s3: "Recaps 2/C.md" });
	});

	it("survives a saved file with anything in it", () => {
		expect(new RecapPaths(null).toJSON()).toEqual({});
		expect(new RecapPaths(["x"]).toJSON()).toEqual({});
		expect(new RecapPaths({ s1: 3, s2: "A.md", s3: "" }).toJSON()).toEqual({ s2: "A.md" });
	});
});
