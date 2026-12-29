import { parse } from "yaml";

/** Minimal stand-in for the parts of the Obsidian API used by data-layer code under test. */
export class Events {
	private handlers: Record<string, ((...a: unknown[]) => void)[]> = {};
	on(name: string, cb: (...a: unknown[]) => void) {
		(this.handlers[name] ??= []).push(cb);
		return { name, cb };
	}
	offref() {}
	trigger(name: string, ...a: unknown[]) {
		for (const cb of this.handlers[name] ?? []) cb(...a);
	}
}

/** Obsidian's path clean-up, as far as tests need it: forward slashes, no doubled or edge slashes. */
export function normalizePath(path: string): string {
	const p = path.replace(/[\\/]+/g, "/").replace(/^\/|\/$/g, "");
	return p || "/";
}

/** Obsidian's YAML parser; it throws on YAML it can't parse, as Obsidian's does. */
export function parseYaml(text: string): unknown {
	return parse(text);
}

/** Just enough of a view to construct one without a DOM. */
export class ItemView {
	constructor(readonly leaf: unknown) {}
	async setState() {}
}

export function setIcon() {}

export class TAbstractFile {
	name = "";
	parent: TFolder | null = null;
	constructor(public path = "") {
		this.name = path.replace(/^.*\//, "");
	}
}
export class TFile extends TAbstractFile {
	get extension() {
		return /\.([^.]*)$/.exec(this.name)?.[1] ?? "";
	}
}
export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];
}
