import type { Agent } from "./types";

/** What a sub-agent is called on the call (#17). */
export type SubagentNaming = "description" | "type" | "nickname";

/** Built-in nicknames: short bird names, easy to tell apart at a glance. */
export const BUILT_IN_NICKNAMES = [
	"Robin", "Wren", "Finch", "Lark", "Heron", "Kestrel", "Swift", "Plover",
	"Tern", "Ibis", "Egret", "Osprey", "Merlin", "Dunlin", "Raven", "Rook",
	"Jay", "Puffin", "Avocet", "Curlew", "Sparrow", "Starling", "Linnet", "Pipit",
];

/** The user's nickname list: one per line or separated by commas; # starts a comment line. */
export function parseNicknames(text: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (line.trim().startsWith("#")) continue;
		for (const part of line.split(",")) {
			const name = part.trim().slice(0, 40);
			const key = name.toLowerCase();
			if (name && !seen.has(key)) {
				seen.add(key);
				out.push(name);
			}
		}
	}
	return out;
}

/** A stable 32-bit hash (FNV-1a). */
function hash(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
	return h >>> 0;
}

/**
 * Nicknames for a session's sub-agents. Each agent starts from the name its id hashes to; one
 * taken by an agent that was active earlier (agents not active yet come last) moves it on to the next free name, and once every name
 * is taken they repeat with a number ("Robin 2"). The same session always gives the same names.
 */
export function assignNicknames(agents: Agent[], list: string[]): Map<string, string> {
	const names = list.length ? list : BUILT_IN_NICKNAMES;
	const out = new Map<string, string>();
	const used = new Set<string>();
	// An agent with no activity yet (firstActivity 0) goes last: sorted first, it would claim a name
	// before agents already shown and then move once its first activity is known.
	const started = (a: Agent) => (a.firstActivity > 0 ? a.firstActivity : Infinity);
	const subs = agents.filter((a) => !a.isMain).sort((a, b) => started(a) - started(b) || a.id.localeCompare(b.id));
	for (const a of subs) {
		const own = a.nickname?.trim();
		if (own && !used.has(own.toLowerCase())) {
			used.add(own.toLowerCase());
			out.set(a.id, own);
			continue;
		}
		const start = hash(a.id) % names.length;
		let picked: string | undefined;
		for (let round = 1; !picked; round++) {
			for (let i = 0; i < names.length && !picked; i++) {
				const candidate = round === 1 ? names[(start + i) % names.length] : `${names[(start + i) % names.length]} ${round}`;
				if (!used.has(candidate.toLowerCase())) picked = candidate;
			}
		}
		used.add(picked.toLowerCase());
		out.set(a.id, picked);
	}
	return out;
}

/**
 * What to call each of a session's sub-agents under the naming setting: its description (the
 * spawn call's), its type, or a nickname. Falls back to the description when there's no type.
 */
export function subagentNames(agents: Agent[], naming: SubagentNaming, nicknames: string[]): Map<string, string> {
	if (naming === "nickname") return assignNicknames(agents, nicknames);
	const out = new Map<string, string>();
	for (const a of agents) {
		if (a.isMain) continue;
		out.set(a.id, naming === "type" && a.type ? a.type : a.name);
	}
	return out;
}
