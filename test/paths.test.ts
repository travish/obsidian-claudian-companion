import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fsp } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { listDirs, listFiles, readJson } from "../src/data/paths";
import { JsonlTail } from "../src/data/transcript";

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

describe("other file-access errors fail the scan", () => {
	const eacces = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
	const enoent = () => Object.assign(new Error("ENOENT: gone"), { code: "ENOENT" });

	it("listFiles skips a file deleted mid-listing but throws when stat is denied", async () => {
		vi.spyOn(fsp, "readdir").mockResolvedValue(["a.jsonl"] as never);
		vi.spyOn(fsp, "stat").mockRejectedValueOnce(enoent());
		await expect(listFiles("/x", () => true)).resolves.toEqual([]);
		vi.spyOn(fsp, "stat").mockRejectedValueOnce(eacces());
		await expect(listFiles("/x", () => true)).rejects.toThrow("EACCES");
	});

	it("readJson tolerates missing and half-written files but throws on denied reads", async () => {
		const read = vi.spyOn(fsp, "readFile");
		read.mockRejectedValueOnce(enoent());
		await expect(readJson("/x.json")).resolves.toBeUndefined();
		read.mockResolvedValueOnce('{"sessionId":' as never);
		await expect(readJson("/x.json")).resolves.toBeUndefined();
		read.mockRejectedValueOnce(eacces());
		await expect(readJson("/x.json")).rejects.toThrow("EACCES");
	});

	it("JsonlTail.read throws when the transcript can't be stat'ed", async () => {
		const stat = vi.spyOn(fsp, "stat");
		stat.mockRejectedValueOnce(enoent());
		await expect(new JsonlTail("/x.jsonl").read()).resolves.toEqual([]);
		stat.mockRejectedValueOnce(eacces());
		await expect(new JsonlTail("/x.jsonl").read()).rejects.toThrow("EACCES");
	});
});
