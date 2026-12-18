import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fsp } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { listDirs, listFiles } from "../src/data/paths";

afterEach(() => vi.restoreAllMocks());

describe("listing errors", () => {
	const missing = join(tmpdir(), "claudian-companion-does-not-exist-" + Date.now());

	it("treats a missing folder as empty", async () => {
		await expect(listFiles(missing, () => true)).resolves.toEqual([]);
		await expect(listDirs(missing)).resolves.toEqual([]);
	});

	it("throws on other errors so a failed scan isn't mistaken for an empty one", async () => {
		const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
		vi.spyOn(fsp, "readdir").mockRejectedValue(err);
		await expect(listFiles("/x", () => true)).rejects.toThrow("EACCES");
		await expect(listDirs("/x")).rejects.toThrow("EACCES");
	});
});
