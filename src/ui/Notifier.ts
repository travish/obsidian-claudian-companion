import { Notice } from "obsidian";
import type ClaudianCompanionPlugin from "../main";
import { NeedsYouTracker, inQuietHours } from "../data/needsYou";
import { SessionView } from "../data/types";
import { sessionTitle } from "./format";
import { t } from "../i18n";
import { currentWindow } from "./internals";
import { PROVIDER_LABEL } from "../views/shared";

const NOTICE_MS = 12_000;

/** Alerts when a Claude session starts needing the user (issue #1). */
export class Notifier {
	private tracker = new NeedsYouTracker();

	constructor(private plugin: ClaudianCompanionPlugin) {}

	/** Call when a store poll fails, so the failure isn't mistaken for consecutive observations. */
	onPollFailed() {
		this.tracker.pollFailed();
	}

	/** Call after every successful store poll. */
	onSessionsChanged() {
		const now = new Date();
		// Always run the tracker so turning notifications on later doesn't alert for old sessions.
		const due = this.tracker.update(this.plugin.store.sessions(), now.getTime());
		const s = this.plugin.settings;
		// The demo's question would alert on every loop.
		if (!s.notifyEnabled || !due.length || this.plugin.store.demoMode) return;
		if (s.quietHoursEnabled && inQuietHours(now, s.quietStart, s.quietEnd)) return;
		for (const v of due) this.alert(v);
	}

	/** `forceDesktop` sends the desktop notification even when Obsidian is focused (used by the test command). */
	alert(v: SessionView, forceDesktop = false) {
		const title = sessionTitle(v);
		const reason = v.reason ?? t("notify.attention");
		const open = () => {
			focusWindow();
			void this.plugin.openCall(v.model.id);
		};

		let button: HTMLButtonElement | undefined;
		const frag = createFragment((f) => {
			f.createEl("strong", { text: t("notify.needsYou", { agent: agentName(v) }) });
			f.createDiv({ text: title });
			f.createDiv({ cls: "cc-notice-reason", text: reason });
			// A real button so the action is reachable by keyboard (Tab + Enter/Space), not only by mouse.
			button = f.createEl("button", { cls: "cc-notice-open mod-cta", text: t("notify.open") });
		});
		const notice = new Notice(frag, NOTICE_MS);
		notice.messageEl.addClass("cc-notice");
		// Clicking anywhere on the notice still works for mouse users.
		notice.messageEl.addEventListener("click", open);
		button?.addEventListener("click", (ev) => {
			// The notice's own handler would call open() a second time.
			ev.stopPropagation();
			notice.hide();
			open();
		});

		// Desktop notification only when Obsidian isn't focused: in front of you, the notice is enough.
		if (this.plugin.settings.notifyDesktop && (forceDesktop || !activeDocument.hasFocus()) && typeof Notification !== "undefined") {
			try {
				const n = new Notification(t("notify.needsYouTitle", { agent: agentName(v), title }), { body: reason, tag: `claudian-companion-${v.model.id}` });
				n.onclick = open;
			} catch (e) {
				console.warn("[claudian-companion] desktop notification failed", e);
			}
		}
	}
}

/** Bring the Obsidian window to the front, restoring it if minimized (window.focus() alone doesn't on Windows). */
function focusWindow() {
	try {
		const win = currentWindow();
		if (win) {
			if (win.isMinimized()) win.restore();
			win.show();
			win.focus();
			return;
		}
	} catch {
		/* not available */
	}
	window.focus();
}

/** Which agent is asking: Claude, or Codex for a Codex session. */
export function agentName(v: SessionView): string {
	return PROVIDER_LABEL[v.model.provider ?? "claude"];
}
