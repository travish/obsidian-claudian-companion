import { homedir } from "os";
import { join, basename } from "path";
import { Dirent, promises as fsp } from "fs";

/** A folder from the setting, with `~` expanded to the home folder. */
function expandHome(p: string, home: string): string {
	return p.startsWith("~") ? join(home, p.slice(1)) : p;
}

/**
 * The Claude config folders the setting names (#18), one per line; empty: $CLAUDE_CONFIG_DIR, else
 * ~/.claude. Repeats are dropped, comparing paths without case on Windows.
 */
export function claudeDirsFromSetting(setting: string, home = homedir(), env = process.env.CLAUDE_CONFIG_DIR): string[] {
	const named = setting
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith("#"))
		.map((l) => expandHome(l, home));
	return uniqueDirs(named.length ? named : [env || join(home, ".claude")]);
}

/** Folders without repeats, keeping the first spelling. */
export function uniqueDirs(dirs: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const d of dirs) {
		const key = d.replace(/[\\/]+$/, "").replace(/\\/g, "/");
		const k = process.platform === "win32" ? key.toLowerCase() : key;
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(d);
	}
	return out;
}

/** Folders in the home folder named like `.claude-work`, which hold a Claude config (a `projects` folder). */
export async function findExtraClaudeDirs(home = homedir()): Promise<string[]> {
	let entries: Dirent[];
	try {
		entries = await fsp.readdir(home, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const e of entries) {
		if (!e.isDirectory() || !/^\.claude-.+/.test(e.name)) continue;
		const dir = join(home, e.name);
		try {
			if ((await fsp.stat(join(dir, "projects"))).isDirectory()) out.push(dir);
		} catch {
			// Not a Claude config folder.
		}
	}
	return out.sort();
}

/** Claude Code names a project folder after its cwd with every non-alphanumeric character replaced by '-'. */
export function encodeProjectDir(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** A folder that doesn't exist (yet) is a genuinely empty listing, not a failure. */
export function isMissing(e: unknown): boolean {
	const code = (e as NodeJS.ErrnoException)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Subfolders of `dir`. Returns [] when `dir` doesn't exist; other errors
 * (permissions, a network drive dropping out) are thrown so the store can
 * tell a failed scan from an empty one.
 */
export async function listDirs(dir: string): Promise<string[]> {
	try {
		const entries = await fsp.readdir(dir, { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
	} catch (e) {
		if (isMissing(e)) return [];
		throw e;
	}
}

export interface FileInfo {
	path: string;
	mtimeMs: number;
	size: number;
}

/** Files in `dir` matching `test`. Same error rules as `listDirs`; a file vanishing mid-listing is skipped. */
export async function listFiles(dir: string, test: (name: string) => boolean): Promise<FileInfo[]> {
	let names: string[];
	try {
		names = await fsp.readdir(dir);
	} catch (e) {
		if (isMissing(e)) return [];
		throw e;
	}
	const out: FileInfo[] = [];
	await Promise.all(
		names.filter(test).map(async (name) => {
			try {
				const st = await fsp.stat(join(dir, name));
				if (st.isFile()) out.push({ path: join(dir, name), mtimeMs: st.mtimeMs, size: st.size });
			} catch (e) {
				// Deleted between readdir and stat: skip it. Anything else fails the scan.
				if (!isMissing(e)) throw e;
			}
		}),
	);
	return out;
}

export function sessionIdFromFile(path: string): string {
	return basename(path).replace(/\.jsonl$/, "");
}

export function agentIdFromFile(path: string): string {
	return basename(path).replace(/\.jsonl$/, "");
}

/**
 * Parse a JSON file. Returns undefined if it doesn't exist or is mid-write
 * (invalid JSON); other read errors are thrown so the scan fails visibly.
 */
export async function readJson<T>(path: string): Promise<T | undefined> {
	let text: string;
	try {
		text = await fsp.readFile(path, "utf8");
	} catch (e) {
		if (isMissing(e)) return undefined;
		throw e;
	}
	try {
		return JSON.parse(text) as T;
	} catch {
		return undefined;
	}
}

/** A Windows path (drive letter or UNC), whatever system reads it. */
export const WINDOWS_PATH = /^([A-Za-z]:[\\/]|\\\\)/;

/**
 * The vault-relative path (forward slashes) of an absolute path inside the vault at `vaultBase`, or
 * undefined. Either separator is accepted; case is ignored for Windows paths only.
 */
export function vaultRelative(path: string, vaultBase: string): string | undefined {
	const base = vaultBase.replace(/\\/g, "/").replace(/\/+$/, "");
	const norm = path.replace(/\\/g, "/");
	if (!base) return undefined;
	const inside = WINDOWS_PATH.test(vaultBase) ? norm.toLowerCase().startsWith(base.toLowerCase() + "/") : norm.startsWith(base + "/");
	return inside ? norm.slice(base.length + 1) : undefined;
}
