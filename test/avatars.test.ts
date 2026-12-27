import { describe, expect, it } from "vitest";
import { AvatarSet, avatarKey } from "../src/ui/avatars";

const img = (basename: string) => ({ basename, src: `app://vault/Avatars/${basename}.png` });

describe("avatar images", () => {
	it("gives an agent the image named after its name, else its type, ignoring case and punctuation", () => {
		const set = new AvatarSet([img("Explore"), img("General purpose"), img("Ada"), img("lead")]);
		expect(set.pick({ isMain: false, key: "a1", names: ["Ada", "Explore"] })?.basename).toBe("Ada");
		expect(set.pick({ isMain: false, key: "a2", names: ["Scout", "explore"] })?.basename).toBe("Explore");
		expect(set.pick({ isMain: false, key: "a3", names: ["Scout", "general-purpose"] })?.basename).toBe("General purpose");
	});

	it("gives the lead lead.png, then an image named after the lead name", () => {
		expect(new AvatarSet([img("Lead"), img("Captain")]).pick({ isMain: true, key: "s", names: ["Captain"] })?.basename).toBe("Lead");
		expect(new AvatarSet([img("Captain"), img("Other")]).pick({ isMain: true, key: "s", names: ["Captain"] })?.basename).toBe("Captain");
	});

	it("picks the same image for an agent every time, whatever the folder's order, and never lead.png", () => {
		const files = ["cat", "dog", "fox", "owl", "lead"].map(img);
		const a = new AvatarSet(files);
		const b = new AvatarSet([...files].reverse());
		for (const key of ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6"]) {
			const who = { isMain: false, key, names: ["Nobody", "unknown-type"] };
			expect(a.pick(who)?.basename).toBe(b.pick(who)?.basename);
			expect(a.pick(who)?.basename).not.toBe("lead");
		}
		const picked = new Set(Array.from({ length: 40 }, (_, i) => a.pick({ isMain: false, key: `k${i}`, names: [] })?.basename));
		expect(picked.size).toBeGreaterThan(1);
	});

	it("falls back to the built-in avatar when there's nothing to pick", () => {
		expect(new AvatarSet([]).pick({ isMain: true, key: "s", names: ["Lead"] })).toBeUndefined();
		expect(new AvatarSet([img("lead")]).pick({ isMain: false, key: "a", names: ["Scout"] })).toBeUndefined();
	});

	it("compares names without case, spaces or punctuation", () => {
		expect(avatarKey("General-Purpose")).toBe(avatarKey("general purpose"));
		expect(avatarKey("Ünïcode_Name")).toBe("ünïcodename");
	});
});
