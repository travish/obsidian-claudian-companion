// Removes release-note lines that point at merge commits.
//
// Feature branches are merged into `preview` with merge commits, and GitHub puts the PR
// title in each merge commit's body. Release-please reads that title as a second
// conventional commit, so every PR shows up twice: once for its own commit (with
// "closes #N") and once for the merge commit. This keeps the first and drops the second.
//
// Usage: node .github/scripts/dedupe-changelog.mjs <merge-shas-file> <markdown-file>...
// The SHA file lists full commit SHAs, one per line (`git rev-list --merges <branch>`).
// Each markdown file is rewritten in place; the script prints how many lines it removed.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ENTRY = /^\* .*\/commit\/([0-9a-f]{40})\)/;

/** Drops changelog entries (`* ...([abc1234](.../commit/<sha>))`) whose commit is in `mergeShas`. */
export function dedupeNotes(text, mergeShas) {
	let removed = 0;
	const lines = text.split("\n").filter((line) => {
		const m = ENTRY.exec(line);
		if (m && mergeShas.has(m[1])) {
			removed++;
			return false;
		}
		return true;
	});
	return { text: lines.join("\n"), removed };
}

/** Reads `git rev-list` output into a set of SHAs. */
export function parseShas(text) {
	return new Set(text.split(/\s+/).filter((s) => /^[0-9a-f]{40}$/.test(s)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const [shaFile, ...files] = process.argv.slice(2);
	if (!shaFile || files.length === 0) {
		console.error("Usage: node .github/scripts/dedupe-changelog.mjs <merge-shas-file> <markdown-file>...");
		process.exit(2);
	}
	const shas = parseShas(readFileSync(shaFile, "utf8"));
	for (const file of files) {
		const { text, removed } = dedupeNotes(readFileSync(file, "utf8"), shas);
		if (removed > 0) writeFileSync(file, text);
		console.log(`${file}: removed ${removed} duplicate line(s)`);
	}
}
