import {
	applySessionEvent,
	emptySessionView,
	fromSnapshot,
	type NoticeWire,
	type ReplicaInfo,
	type SequencedEvent,
	type SessionEvent,
	type SessionHistoryPage,
	type SessionSnapshot,
	type SessionView,
} from "@omp-web/protocol";
import type { FormDraft } from "../components/form-request";
import { type DraftAttachments, NO_ATTACHMENTS } from "../lib/draft-attachments";

/**
 * One-shot requests from an extension (`set_editor_text`, `open_url`). They are per-client state, not part of the shared
 * view: what to do about them is up to this client's user (see `AttentionBar`).
 */
export type AttentionItem =
	| { id: number; kind: "editor_text"; text: string }
	| { id: number; kind: "open_url"; url: string; launchUrl?: string; instructions?: string };

/** Pending attention items kept per session; the oldest is dropped beyond this. */
const MAX_ATTENTION = 5;

function toAttention(id: number, ev: SessionEvent): AttentionItem | null {
	switch (ev.k) {
		case "editor_text":
			return { id, kind: "editor_text", text: ev.text };
		case "open_url":
			return { id, kind: "open_url", url: ev.url, launchUrl: ev.launchUrl, instructions: ev.instructions };
		default:
			return null;
	}
}

export interface SessionState {
	view: SessionView;
	/** Unsent composer text, local to this client and retained when its view unmounts. */
	draft: string;
	/** What the draft's `[Image #N]` / `[Paste #N]` markers stand for; kept with the draft. */
	attachments: DraftAttachments;
	/** Highest seq applied; sent as `lastSeq` when (re)subscribing. 0 until the first snapshot. */
	lastSeq: number;
	/** Daemon log the seq belongs to (from the snapshot); a different epoch makes the daemon answer with a snapshot. */
	epoch: string | null;
	/** True until the first snapshot arrives. */
	loading: boolean;
	/** Set when subscribing to the session failed (timed out, daemon no longer knows it, etc.). */
	lost: string | null;
	/** A retry of a failed subscribe is in flight. */
	retrying: boolean;
	/**
	 * Set while the session's machine is offline: the replica is kept but nothing can be fetched or sent until the machine
	 * registers again (not an error, unlike `lost`). Cleared when it does.
	 */
	waiting: string | null;
	/**
	 * Set while the session is served from the gateway's copy of the transcript because its machine is offline (read-only,
	 * possibly behind the machine). Cleared when the machine's own snapshot arrives after it reconnected.
	 */
	replica: ReplicaInfo | null;
	/** Undismissed attention items, newest last, each identified by the seq of its event. Cleared by a snapshot. */
	attention: readonly AttentionItem[];
	/** Notices of `view.notices` this client's user closed (the view is shared by all clients). Cleared by a snapshot. */
	dismissedNotices: ReadonlySet<NoticeWire>;
	/** Committed entries before the first of `view.entries` not read yet (a long transcript arrives tail first). */
	omitted: number;
	/** A page of earlier entries is being read. */
	loadingEarlier: boolean;
	/** Why the last read of earlier entries failed; cleared by the next attempt. */
	earlierError: string | null;
}

const NONE_DISMISSED: ReadonlySet<NoticeWire> = new Set();

/** High-rate events whose publish may wait for the next animation frame; every other event publishes synchronously. */
function isCoalescable(ev: SessionEvent): boolean {
	return ev.k === "agent" && (ev.event.type === "message_update" || ev.event.type === "tool_execution_update");
}

type FrameScheduler = (callback: () => void) => () => void;

const rafScheduler: FrameScheduler = callback => {
	if (typeof requestAnimationFrame === "function") {
		const id = requestAnimationFrame(callback);
		return () => cancelAnimationFrame(id);
	}
	const timer = setTimeout(callback, 16);
	return () => clearTimeout(timer);
};

/**
 * What of a session survives a page load (see `LocalCache`): the folded view and the position in the daemon's log it
 * was folded up to, so the next subscribe asks only for what came after.
 */
export interface SavedSession {
	view: SessionView;
	lastSeq: number;
	epoch: string;
	omitted: number;
}

/**
 * Client-side replica of one session, folded from the daemon's snapshot + sequenced events with the same reducer the
 * daemon uses. Exposes a `useSyncExternalStore`-compatible subscribe/getSnapshot pair; the snapshot object changes
 * identity per publish. Streaming updates are applied immediately but published at most once per frame.
 */
export class SessionStore {
	#state: SessionState = {
		view: emptySessionView,
		draft: "",
		attachments: NO_ATTACHMENTS,
		lastSeq: 0,
		epoch: null,
		loading: true,
		lost: null,
		retrying: false,
		waiting: null,
		replica: null,
		attention: [],
		dismissedNotices: NONE_DISMISSED,
		omitted: 0,
		loadingEarlier: false,
		earlierError: null,
	};
	#published: SessionState = this.#state;
	#listeners = new Set<() => void>();
	#cancelFrame: (() => void) | null = null;
	/** What the user entered in the form omp is asking, not submitted yet; read only when its dialog mounts. */
	formDraft: { requestId: string; draft: FormDraft } | null = null;

	constructor(
		readonly id: string,
		private readonly schedule: FrameScheduler = rafScheduler,
		private readonly now: () => number = Date.now,
	) {}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): SessionState => this.#published;

	setDraft = (draft: string, attachments: DraftAttachments = this.#state.attachments): void => {
		if (this.#state.draft === draft && this.#state.attachments === attachments) return;
		this.#state = { ...this.#state, draft, attachments };
		this.#publish();
	};

	/** Current applied state, including changes not yet published (tests, resubscribe). */
	get lastSeq(): number {
		return this.#state.lastSeq;
	}

	get epoch(): string | null {
		return this.#state.epoch;
	}

	/** The state to keep across page loads; null while there is none worth resuming from. */
	saved(): SavedSession | null {
		const { view, lastSeq, epoch, omitted, replica } = this.#state;
		// The gateway's copy has no position in the machine's log: the machine's own snapshot replaces it anyway.
		return epoch === null || replica !== null ? null : { view, lastSeq, epoch, omitted };
	}

	/**
	 * Starts from what an earlier page load kept. Only an untouched store takes it: anything received meanwhile is
	 * newer. The daemon decides what follows the next subscribe: a replay from `lastSeq`, or a snapshot that replaces
	 * all of this (another epoch, or the events since were evicted).
	 */
	restore(saved: SavedSession): void {
		if (!this.#state.loading || this.#state.epoch !== null || this.#state.lastSeq !== 0) return;
		this.#state = { ...this.#state, ...saved, loading: false };
		this.#publish();
	}

	applySnapshot(seq: number, epoch: string, snapshot: SessionSnapshot): void {
		this.#state = {
			view: fromSnapshot(snapshot),
			draft: this.#state.draft,
			attachments: this.#state.attachments,
			lastSeq: seq,
			epoch,
			loading: false,
			lost: null,
			retrying: false,
			// A copy served by the gateway is a snapshot too, but its machine is still unreachable.
			waiting: this.#state.replica === null ? null : this.#state.waiting,
			replica: this.#state.replica,
			attention: [],
			dismissedNotices: NONE_DISMISSED,
			omitted: snapshot.omitted ?? 0,
			loadingEarlier: false,
			earlierError: null,
		};
		this.#publish();
	}

	/**
	 * Starts reading the page of entries before the first one held: returns that entry's id to ask for, or null when
	 * nothing is left before it or a page is already being read.
	 */
	beginEarlier(): string | null {
		const first = this.#state.view.entries[0];
		if (this.#state.omitted === 0 || this.#state.loadingEarlier || !first) return null;
		this.#state = { ...this.#state, loadingEarlier: true, earlierError: null };
		this.#publish();
		return first.id;
	}

	/** The page before entry `beforeId` arrived; dropped when the entries were replaced meanwhile (snapshot, branch switch). */
	applyEarlier(beforeId: string, page: SessionHistoryPage): void {
		const { view } = this.#state;
		const current = view.entries[0]?.id === beforeId && this.#state.omitted > 0;
		this.#state = {
			...this.#state,
			...(current ? { view: { ...view, entries: [...page.entries, ...view.entries] }, omitted: page.omitted } : {}),
			loadingEarlier: false,
		};
		this.#publish();
	}

	failEarlier(error: string): void {
		this.#state = { ...this.#state, loadingEarlier: false, earlierError: error };
		this.#publish();
	}

	applyEvents(events: readonly SequencedEvent[]): void {
		let view = this.#state.view;
		let attention = this.#state.attention;
		let lastSeq = this.#state.lastSeq;
		let omitted = this.#state.omitted;
		let urgent = false;
		let applied = false;
		for (const { seq, ev } of events) {
			if (seq <= lastSeq) continue; // duplicate from a replay overlapping live delivery
			view = applySessionEvent(view, ev, this.now());
			// A branch switch carries the whole new branch.
			if (ev.k === "entries" && ev.reset) omitted = 0;
			const item = toAttention(seq, ev);
			if (item) attention = [...attention, item].slice(-MAX_ATTENTION);
			lastSeq = seq;
			applied = true;
			if (!isCoalescable(ev)) urgent = true;
		}
		if (!applied) return;
		this.#state = { ...this.#state, view, attention, lastSeq, omitted, loading: false };
		if (urgent) this.#publish();
		else this.#scheduleFrame();
	}

	dismissAttention(id: number): void {
		if (!this.#state.attention.some(item => item.id === id)) return;
		this.#state = { ...this.#state, attention: this.#state.attention.filter(item => item.id !== id) };
		this.#publish();
	}

	dismissNotices = (notices: readonly NoticeWire[]): void => {
		const { view, dismissedNotices } = this.#state;
		// Only what the view still holds: the set never outgrows the notices.
		const dismissed = view.notices.filter(n => dismissedNotices.has(n) || notices.includes(n));
		this.#state = { ...this.#state, dismissedNotices: new Set(dismissed) };
		this.#publish();
	};

	markLost(reason: string): void {
		this.#state = { ...this.#state, loading: false, lost: reason, retrying: false };
		this.#publish();
	}

	/** Records whether a retry of a failed subscribe is in flight. */
	setRetrying(retrying: boolean): void {
		if (this.#state.retrying === retrying) return;
		this.#state = { ...this.#state, retrying };
		this.#publish();
	}

	/**
	 * The daemon (or gateway copy) accepted the subscribe: clears any previous failure and retry state. Restores
	 * `loading` when no snapshot or event has arrived yet (the snapshot frames are still on their way); a replay
	 * against an existing snapshot stays settled.
	 */
	markSubscribed(): void {
		const loading =
			this.#state.loading || (this.#state.lost !== null && this.#state.epoch === null && this.#state.lastSeq === 0);
		if (this.#state.lost === null && !this.#state.retrying && this.#state.loading === loading) return;
		this.#state = { ...this.#state, lost: null, retrying: false, loading };
		this.#publish();
	}

	/** The machine hosting the session is (un)reachable; `null` clears it. */
	setWaiting(reason: string | null): void {
		if (this.#state.waiting === reason) return;
		this.#state = { ...this.#state, waiting: reason };
		this.#publish();
	}

	/** The session is (`info`) or is no longer (`null`) served from the gateway's copy. */
	setReplica(info: ReplicaInfo | null): void {
		if (this.#state.replica === info) return;
		this.#state = { ...this.#state, replica: info };
		this.#publish();
	}

	/** Forces the next subscribe to request a full snapshot (the daemon sent one that could not be assembled). */
	resetSeq(): void {
		this.#state = { ...this.#state, lastSeq: 0, epoch: null };
	}

	#scheduleFrame(): void {
		if (this.#cancelFrame) return;
		this.#cancelFrame = this.schedule(() => {
			this.#cancelFrame = null;
			this.#publish();
		});
	}

	#publish(): void {
		if (this.#cancelFrame) {
			this.#cancelFrame();
			this.#cancelFrame = null;
		}
		this.#published = this.#state;
		for (const listener of this.#listeners) listener();
	}
}
