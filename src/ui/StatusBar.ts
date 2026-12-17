import { SessionStore } from "../data/store";

export class StatusBar {
	constructor(private el: HTMLElement, private store: SessionStore, onClick: () => void) {
		el.addClass("cc-statusbar", "mod-clickable");
		el.setAttr("aria-label", "Claude sessions: open board");
		el.addEventListener("click", onClick);
	}

	render(visible: boolean) {
		this.el.toggle(visible);
		if (!visible) return;
		const views = this.store.sessions();
		const needs = views.filter((v) => v.state === "needs-you").length;
		const working = views.filter((v) => v.state === "working").length;
		const waiting = views.filter((v) => v.state === "waiting").length;
		this.el.empty();
		this.el.toggleClass("cc-needs-you", needs > 0);
		this.el.toggleClass("cc-active", working > 0);
		const parts: string[] = [];
		if (needs) parts.push(`${needs} needs you`);
		if (working) parts.push(`${working} working`);
		if (waiting) parts.push(`${waiting} your turn`);
		this.el.createSpan({ cls: "cc-statusbar-dot" });
		this.el.createSpan({ text: parts.length ? parts.join(" · ") : "agents idle" });
	}
}
