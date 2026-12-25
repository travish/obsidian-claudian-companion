import { describe, expect, it } from "vitest";
import type { App, TFile } from "obsidian";
import { findRecapNote, rememberRecap } from "../src/recap/findRecap";

interface Note {
	text: string;
	/** What the metadata cache says the note's session id is; null: no entry for the note at all. */
	cached?: string | null;
}

/** A vault of notes by path, with what the cache knows of each, and a record of the notes read. */
function vault(notes: Record<string, Note>) {
	const files = Object.keys(notes).map((path) => {
		const dir = path.includes("/") ? path.replace(/\/[^/]*$/, "") : "/";
		return { path, parent: { path: dir } } as unknown as TFile;
	});
	const read: string[] = [];
	const app = {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
			cachedRead: async (f: TFile) => (read.push(f.path), notes[f.path].text),
		},
		metadataCache: {
			getFileCache: (f: TFile) => {
				const c = notes[f.path].cached;
				return c === null ? null : { frontmatter: c === undefined ? {} : { session_id: c } };
			},
		},
	} as unknown as App;
	return { app, read, file: (p: string) => files.find((f) => f.path === p)! };
}

const recap = (id: string) => `---\nsession_id: ${id}\n---\n\n## Recap\n`;

describe("findRecapNote", () => {
	it("finds a note through the cache, checked against the file", async () => {
		const { app } = vault({
			"Recaps/A.md": { text: recap("s1"), cached: "s1" },
			// The cache is behind: the id was removed from this note since.
			"Recaps/B.md": { text: "No id now", cached: "s2" },
		});
		expect((await findRecapNote(app, "s1", "Recaps"))?.path).toBe("Recaps/A.md");
		expect(await findRecapNote(app, "s2", "Recaps")).toBeUndefined();
	});

	it("finds a note in the recap folder whose cache entry is out of date", async () => {
		const { app } = vault({ "Recaps/Old/A.md": { text: recap("s1"), cached: undefined } });
		expect((await findRecapNote(app, "s1", "Recaps"))?.path).toBe("Recaps/Old/A.md");
	});

	it("finds a note the cache hasn't read yet, wherever it is", async () => {
		const { app } = vault({ "Moved/A.md": { text: recap("s1"), cached: null } });
		expect((await findRecapNote(app, "s1", "Recaps"))?.path).toBe("Moved/A.md");
	});

	it("reads no other notes when the cache knows one, nor notes it knows outside the recap folder", async () => {
		const known = vault({ "Recaps/A.md": { text: recap("s1"), cached: "s1" }, "Other.md": { text: "x", cached: undefined } });
		await findRecapNote(known.app, "s1", "Recaps");
		expect(known.read).toEqual(["Recaps/A.md"]);
		const none = vault({ "Recaps/A.md": { text: "x", cached: undefined }, "Other.md": { text: recap("s1"), cached: undefined } });
		expect(await findRecapNote(none.app, "s1", "Recaps")).toBeUndefined();
		expect(none.read).toEqual(["Recaps/A.md"]);
	});

	it("in the top folder, reads only its own notes", async () => {
		const { app, read } = vault({ "A.md": { text: recap("s1"), cached: undefined }, "Deep/B.md": { text: recap("s1"), cached: undefined } });
		expect((await findRecapNote(app, "s1", ""))?.path).toBe("A.md");
		expect(read).toEqual(["A.md"]);
	});

	it("prefers a note in the recap folder, and one made since Obsidian started", async () => {
		const { app, file } = vault({
			"Elsewhere/A.md": { text: recap("s1"), cached: "s1" },
			"Recaps/B.md": { text: recap("s1"), cached: "s1" },
			"Moved/C.md": { text: recap("s9"), cached: null },
		});
		expect((await findRecapNote(app, "s1", "Recaps"))?.path).toBe("Recaps/B.md");
		rememberRecap("s9", file("Moved/C.md"));
		expect((await findRecapNote(app, "s9", "Recaps"))?.path).toBe("Moved/C.md");
	});
});
