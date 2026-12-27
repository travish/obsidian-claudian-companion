/** Image types an avatar can be: what Obsidian shows in a note. */
export const AVATAR_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "bmp"]);

/** An image in the avatar folder. */
export interface AvatarImage {
	/** File name without extension, e.g. "Explore". */
	basename: string;
	/** Where the view loads it from (Obsidian's resource path). */
	src: string;
}

/** Who an avatar is for. */
export interface AvatarFor {
	isMain: boolean;
	/** The agent's id, or the session id for the lead: what keeps the pick the same between redraws. */
	key: string;
	/** Names to match a file name against, best first: the lead name, or a sub-agent's name then its type. */
	names: (string | undefined)[];
}

/** A stable 32-bit hash (FNV-1a). */
function hash(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
	return h >>> 0;
}

/** The reserved file name for the lead agent. */
const LEAD = "lead";

/** A name as file names are compared: case, spaces and punctuation don't matter ("General purpose" = "general-purpose"). */
export function avatarKey(name: string): string {
	return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * The avatar folder's images, sorted, so a deterministic pick doesn't depend on the folder's order.
 * Every image but lead.png is the pool an agent with no image of its own is given one from. An
 * image named after an agent stays in it: which names and types a session uses isn't known up
 * front, and leaving them out as agents appear would change the picks of agents already shown.
 */
export class AvatarSet {
	private byName = new Map<string, AvatarImage>();
	private pool: AvatarImage[];

	constructor(images: AvatarImage[]) {
		const sorted = [...images].sort((a, b) => a.basename.localeCompare(b.basename) || a.src.localeCompare(b.src));
		for (const img of sorted) {
			const k = avatarKey(img.basename);
			if (k && !this.byName.has(k)) this.byName.set(k, img);
		}
		// The lead's image is the lead's alone: it isn't handed out to sub-agents.
		this.pool = sorted.filter((img) => avatarKey(img.basename) !== LEAD);
	}

	get size(): number {
		return this.byName.size;
	}

	/**
	 * The image for an agent: the file named after it ("lead" for the lead, else its name or type),
	 * else one from the pool picked by its key, so it keeps the same one (possibly one named after another agent). Undefined: draw the built-in avatar.
	 */
	pick(who: AvatarFor): AvatarImage | undefined {
		const names = who.isMain ? [LEAD, ...who.names] : who.names;
		for (const n of names) {
			const img = n ? this.byName.get(avatarKey(n)) : undefined;
			if (img) return img;
		}
		if (!this.pool.length) return undefined;
		return this.pool[hash(who.key) % this.pool.length];
	}
}
