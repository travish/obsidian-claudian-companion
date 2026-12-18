import { Notice } from "obsidian";
import type ClaudianCompanionPlugin from "../main";
import { NeedsYouTracker, inQuietHours } from "../data/needsYou";
import { SessionView } from "../data/types";
import { sessionTitle } from "./format";

const NOTICE_MS = 12_000;

/** Alerts when a Claude session starts needing the user (issue #1). */
export class Notifier {
	private tracker = new NeedsYouTracker();

	constructor(private plugin: ClaudianCompanionPlugin) {}

	/** Call after every store poll. */
	onSessionsChanged() {
		const now = new Date();
		// Always run the tracker so turning notifications on later doesn't alert for old sessions.
		const due = this.tracker.update(this.plugin.store.sessions(), now.getTime());
		const s = this.plugin.settings;
		if (!s.notifyEnabled || !due.length) return;
		if (s.quietHoursEnabled && inQuietHours(now, s.quietStart, s.quietEnd)) return;
		for (const v of due) this.alert(v);
	}

	/** `forceDesktop` sends the desktop notification even when Obsidian is focused (used by the test command). */
	alert(v: SessionView, forceDesktop = false) {
		const title = sessionTitle(v);
		const reason = v.reason ?? "Needs your attention";
		const open = () => {
			focusWindow();
			void this.plugin.openCall(v.model.id);
		};

		const frag = createFragment((f) => {
			f.createEl("strong", { text: "Claude needs you" });
			f.createDiv({ text: title });
			f.createDiv({ cls: "cc-notice-reason", text: reason });
			f.createDiv({ cls: "cc-notice-hint", text: "Click to open the live call" });
		});
		const notice = new Notice(frag, NOTICE_MS);
		notice.noticeEl.addClass("cc-notice");
		notice.noticeEl.addEventListener("click", open);

		// Desktop notification only when Obsidian isn't focused: in front of you, the notice is enough.
		if (this.plugin.settings.notifyDesktop && (forceDesktop || !document.hasFocus()) && typeof Notification !== "undefined") {
			try {
				const n = new Notification(`Claude needs you: ${title}`, { body: reason, tag: `claudian-companion-${v.model.id}` });
				n.onclick = open;
			} catch (e) {
				console.warn("[claudian-companion] desktop notification failed", e);
			}
		}
	}
}

/** Bring the Obsidian window to the front (a plain window.focus() doesn't raise it on Windows). */
function focusWindow() {
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const win = require("electron")?.remote?.getCurrentWindow?.();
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
