import {
	applySessionEvent,
	emptySessionView,
	toSnapshot,
	type SequencedEvent,
	type SessionEvent,
	type SessionHistoryPage,
	type SessionInfo,
	type SessionSnapshot,
	type SessionView,
} from "@omp-web/protocol";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { EventLog, type EventLogOptions } from "./event-log";

export type SubscribeResult =
	| { kind: "snapshot"; seq: number; epoch: string; snapshot: SessionSnapshot }
	| { kind: "replay"; events: SequencedEvent[] };

export type SessionListener = (events: SequencedEvent[]) => void;

/** What the websocket server needs from any session a client can look at: a hosted one or one read from disk. */
export interface SessionHandle {
	readonly id: string;
	readonly info: SessionInfo;
	subscribe(
		listener: SessionListener,
		lastSeq: number,
		epoch: string | undefined,
	): { result: SubscribeResult; unsubscribe: () => void };
	/** The page of committed entries before `beforeId` (see {@link ViewChannel.history}). */
	history(beforeId: string): SessionHistoryPage;
}

/** About how much of a transcript's tail (serialized) a snapshot carries; the rest is read with `session.history`. */
export const SNAPSHOT_TAIL_BYTES = 128 * 1024;
/** About how much one `session.history` page carries. */
export const HISTORY_PAGE_BYTES = 256 * 1024;

/**
 * Where a page of `entries` ending before index `end` starts: entries are taken newest first without crossing
 * `maxBytes` (always at least one), then the start moves back past tool results, so a page never separates a tool call
 * from its results.
 */
export function pageStart(entries: readonly SessionEntry[], end: number, maxBytes: number): number {
	let start = end;
	let bytes = 0;
	while (start > 0) {
		const size = JSON.stringify(entries[start - 1]).length;
		if (start < end && bytes + size > maxBytes) break;
		bytes += size;
		start--;
	}
	while (start > 0) {
		const entry = entries[start]!;
		if (entry.type !== "message" || entry.message.role !== "toolResult") break;
		start--;
	}
	return start;
}

export const DEFAULT_LOG: EventLogOptions = { maxEvents: 5_000, maxBytes: 32 * 1024 * 1024 };

/**
 * The event log, the folded view and the subscriber set of one session. Every change goes through {@link emit}, so
 * log, view and subscribers cannot diverge. Shared by hosted sessions (events come from an omp process) and stored
 * sessions (events come from re-reading the file).
 */
export class ViewChannel {
	readonly #log: EventLog;
	readonly #now: () => number;
	readonly #afterApply: (() => void) | undefined;
	readonly #listeners = new Set<SessionListener>();
	#view: SessionView = emptySessionView;

	constructor(options: { log?: EventLogOptions; now: () => number; afterApply?: () => void; epoch?: string }) {
		this.#log = new EventLog(options.log ?? DEFAULT_LOG, options.epoch);
		this.#now = options.now;
		this.#afterApply = options.afterApply;
	}

	get view(): SessionView {
		return this.#view;
	}

	get epoch(): string {
		return this.#log.epoch;
	}

	get headSeq(): number {
		return this.#log.headSeq;
	}

	get listenerCount(): number {
		return this.#listeners.size;
	}

	/** Replaces the view without logging: subscribers get it through a snapshot (initial load only). */
	seed(view: SessionView): void {
		this.#view = view;
	}

	/** Retained log events with `seq > lastSeq`, or null when some were evicted. */
	eventsAfter(lastSeq: number): SequencedEvent[] | null {
		return this.#log.since(lastSeq);
	}

	/** Folds into the view, appends to the log, fans out. */
	emit(ev: SessionEvent, bytes = 256): void {
		this.#view = applySessionEvent(this.#view, ev, this.#now());
		const sequenced = this.#log.append(ev, bytes);
		this.#afterApply?.();
		for (const listener of this.#listeners) listener([sequenced]);
	}

	/**
	 * Returns what the client needs to reach the current state; live events follow through `listener`. A client of this
	 * epoch gets a replay even from seq 0 (it holds the seeded view): nothing at all when it is up to date.
	 */
	subscribe(
		listener: SessionListener,
		lastSeq: number,
		epoch: string | undefined,
	): { result: SubscribeResult; unsubscribe: () => void } {
		const replay = epoch === this.#log.epoch ? this.#log.since(lastSeq) : null;
		// Synchronous from here to the listener registration: no event can fall between result and live stream.
		const result: SubscribeResult = replay
			? { kind: "replay", events: replay }
			: { kind: "snapshot", seq: this.#log.headSeq, epoch: this.#log.epoch, snapshot: this.#tailSnapshot() };
		this.#listeners.add(listener);
		return { result, unsubscribe: () => this.#listeners.delete(listener) };
	}

	/** The page of committed entries before `beforeId` in the current view; throws when the view does not hold it. */
	history(beforeId: string): SessionHistoryPage {
		const entries = this.#view.entries;
		const end = entries.findIndex(entry => entry.id === beforeId);
		if (end < 0) throw new Error("the transcript changed: reopen the session");
		const start = pageStart(entries, end, HISTORY_PAGE_BYTES);
		return { entries: entries.slice(start, end), omitted: start };
	}

	/** The view with only the newest entries: a long transcript's earlier ones are read page by page. */
	#tailSnapshot(): SessionSnapshot {
		const snapshot = toSnapshot(this.#view);
		const start = pageStart(snapshot.entries, snapshot.entries.length, SNAPSHOT_TAIL_BYTES);
		if (start === 0) return snapshot;
		return { ...snapshot, entries: snapshot.entries.slice(start), omitted: start };
	}
}
