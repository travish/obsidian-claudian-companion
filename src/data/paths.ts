import { homedir } from "os";
import { join, basename } from "path";
import { promises as fsp } from "fs";

/** The Claude config dir: setting, then $CLAUDE_CONFIG_DIR, then ~/.claude. */
export function resolveClaudeDir(setting: string): string {
	const s = setting.trim();
	if (s) return s.startsWith("~") ? join(homedir(), s.slice(1)) : s;
	return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/** Claude Code names a project folder after its cwd with every non-alphanumeric character replaced by '-'. */
export function encodeProjectDir(cwd: string): string {
	return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export async function listDirs(dir: string): Promise<string[]> {
	try {
		const entries = await fsp.readdir(dir, { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
	} catch {
		return [];
	}
}

export interface FileInfo {
	path: string;
	mtimeMs: number;
	size: number;
}

export async function listFiles(dir: string, test: (name: string) => boolean): Promise<FileInfo[]> {
	let names: string[];
	try {
		names = await fsp.readdir(dir);
	} catch {
		return [];
	}
	const out: FileInfo[] = [];
	await Promise.all(
		names.filter(test).map(async (name) => {
			try {
				const st = await fsp.stat(join(dir, name));
				if (st.isFile()) out.push({ path: join(dir, name), mtimeMs: st.mtimeMs, size: st.size });
			} catch {
				/* vanished */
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

export async function readJson<T>(path: string): Promise<T | undefined> {
	try {
		return JSON.parse(await fsp.readFile(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}
