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
