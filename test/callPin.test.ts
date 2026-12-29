import { describe, expect, it } from "vitest";
import { newSession } from "../src/data/transcript";
import { DEFAULT_TEXT_LIMITS, SessionView } from "../src/data/types";
import type ClaudianCompanionPlugin from "../src/main";
import { CallView } from "../src/views/CallView";

const session = (id: string) =>
	({ model: Object.assign(newSession(id, "", "", DEFAULT_TEXT_LIMITS), { title: id }), state: "working", indicators: { quiet: false, failures: 0, looping: false } }) as SessionView;

/** A call view over a made-up store: "newest" is the newest session, the first in `views` the most urgent. */
function setup(ids: string[], followNewest = true) {
	const store = {
		views: ids.map(session),
		loading: false,
		demoMode: false,
		sessions() {
			return this.views;
		},
		get(id: string) {
			return this.views.find((v) => v.model.id === id);
		},
		newestActive() {
			return this.get("newest");
		},
	};
	const view = new CallView({} as never, { store, settings: { followNewest } } as unknown as ClaudianCompanionPlugin);
	const show = (...now: string[]) => (store.views = now.map(session));
	return { store, view, show, pin: () => view.getState().sessionId };
}

interface FakeOption {
	value: string;
	selected?: boolean;
}

/** The session dropdown's options, as the header builds them. */
function options(view: CallView): FakeOption[] {
	const found: FakeOption[] = [];
	const el = (): Record<string, unknown> => ({
		createDiv: el,
		createSpan: el,
		createEl: (tag: string, o?: { value?: string }) => {
			if (tag !== "option") return el();
			const option: FakeOption = { value: o?.value ?? "" };
			found.push(option);
			return option;
		},
	});
	(view as unknown as { buildHeader(h: unknown, v: undefined, now: number): void }).buildHeader(el(), undefined, 0);
	return found;
}

describe("a call pinned to a session that left the board (#146)", () => {
	it("keeps the pin while its session is there", () => {
		const { view, pin } = setup(["urgent", "pinned", "newest"]);
		view.showSession("pinned");
		view.onSessionsRead();
		expect(view.shownSessionId()).toBe("pinned");
		expect(pin()).toBe("pinned");
		expect(options(view).filter((o) => o.selected).map((o) => o.value)).toEqual(["pinned"]);
	});

	it.each([
		[true, "newest"],
		[false, "urgent"],
	])("clears the pin and follows as when unpinned (follow newest: %s)", (followNewest, expected) => {
		const { view, show, pin } = setup(["urgent", "pinned", "newest"], followNewest);
		view.showSession("pinned");
		show("urgent", "newest");
		view.onSessionsRead();
		expect(view.shownSessionId()).toBe(expected);
		expect(pin()).toBeUndefined();
		// Nothing is marked selected, so the dropdown shows its first option: the default.
		const opts = options(view);
		expect(opts[0].value).toBe("");
		expect(opts.some((o) => o.selected)).toBe(false);
		// Cleared for good: the session coming back doesn't take the call over.
		show("urgent", "pinned", "newest");
		view.onSessionsRead();
		expect(view.shownSessionId()).toBe(expected);
	});

	it("clears a pin restored from the workspace once sessions are read, not before", async () => {
		const { view, show, pin } = setup([]);
		await view.setState({ sessionId: "pinned" }, {} as never);
		expect(pin()).toBe("pinned");
		show("newest");
		expect(view.shownSessionId()).toBe("newest");
		expect(pin()).toBe("pinned");
		view.onSessionsRead();
		expect(pin()).toBeUndefined();
	});

	it.each(["loading", "demoMode"] as const)("keeps the pin while real sessions aren't shown (%s)", (flag) => {
		const { view, store, show, pin } = setup(["pinned", "newest"]);
		view.showSession("pinned");
		store[flag] = true;
		show("newest");
		view.onSessionsRead();
		expect(view.shownSessionId()).toBe("newest");
		expect(pin()).toBe("pinned");
		store[flag] = false;
		show("pinned", "newest");
		view.onSessionsRead();
		expect(view.shownSessionId()).toBe("pinned");
	});
});
