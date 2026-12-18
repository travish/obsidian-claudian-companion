import { SessionView } from "./types";

/**
 * Decides when to alert about sessions that need the user.
 *
 * - Alerts once per transition into `needs-you`, not on every poll.
 * - The state must hold for `confirmPolls` consecutive polls first, so a
 *   brief misclassification (e.g. a slow file system delaying a tool result)
 *   doesn't alert.
 * - Sessions already waiting when tracking starts (the first update) are
 *   treated as seen and don't alert.
 * - A session that disappears from the list (e.g. while the store re-reads
 *   after a settings change, or a scan fails) keeps its alerted status, so it
 *   doesn't re-alert when it comes back unchanged. Its confirmation streak is
 *   reset, though: the state must again be seen on `confirmPolls` consecutive
 *   polls before a first alert.
 */
export class NeedsYouTracker {
	private streak = new Map<string, number>();
	private alerted = new Set<string>();
	private lastSeen = new Map<string, number>();
	private started = false;

	constructor(private confirmPolls = 2, private forgetAfterMs = 24 * 3600_000) {}

	/**
	 * Call when a poll failed to read sessions. A failed poll breaks any run of
	 * consecutive needs-you observations, but keeps alerted sessions and does
	 * not end startup suppression: only a successful snapshot does that.
	 */
	pollFailed(): void {
		this.streak.clear();
	}

	/** Feed the latest sessions from a successful poll; returns those to alert about now. */
	update(views: SessionView[], now: number): SessionView[] {
		const out: SessionView[] = [];
		const present = new Set(views.map((v) => v.model.id));
		// A poll where the session wasn't seen breaks the run of consecutive observations.
		for (const id of [...this.streak.keys()]) if (!present.has(id)) this.streak.delete(id);
		for (const v of views) {
			const id = v.model.id;
			this.lastSeen.set(id, now);
			if (v.state !== "needs-you") {
				this.streak.delete(id);
				this.alerted.delete(id);
				continue;
			}
			if (!this.started) {
				this.alerted.add(id);
				continue;
			}
			const n = (this.streak.get(id) ?? 0) + 1;
			this.streak.set(id, n);
			if (n >= this.confirmPolls && !this.alerted.has(id)) {
				this.alerted.add(id);
				out.push(v);
			}
		}
		this.started = true;
		for (const [id, t] of this.lastSeen) {
			if (now - t > this.forgetAfterMs) {
				this.lastSeen.delete(id);
				this.streak.delete(id);
				this.alerted.delete(id);
			}
		}
		return out;
	}
}

/** "HH:MM" → minutes after midnight, or undefined if malformed. */
export function parseClock(s: string): number | undefined {
	const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(s);
	if (!m) return undefined;
	const h = Number(m[1]);
	const min = Number(m[2]);
	return h < 24 && min < 60 ? h * 60 + min : undefined;
}

/** Whether `date` falls in [start, end), wrapping past midnight when end <= start. */
export function inQuietHours(date: Date, start: string, end: string): boolean {
	const s = parseClock(start);
	const e = parseClock(end);
	if (s === undefined || e === undefined || s === e) return false;
	const t = date.getHours() * 60 + date.getMinutes();
	return s < e ? t >= s && t < e : t >= s || t < e;
}
