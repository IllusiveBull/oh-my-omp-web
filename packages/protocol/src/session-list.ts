import type { GatewaySessionInfo } from "./messages";

/** A `sessions.patch` frame: what changed in one machine's session list since the list the browser already holds. */
export interface SessionsPatch {
	t: "sessions.patch";
	m: string;
	/** Entries that are new or changed, whole. */
	upsert: GatewaySessionInfo[];
	/** Ids no longer listed. */
	remove: string[];
	/** The whole list's ids in list order; absent when the order of the kept entries did not change and nothing was added. */
	order?: string[];
}

/** One machine's session list as a browser holds it: each entry's JSON by id, in list order. */
export type HeldSessionList = ReadonlyMap<string, string>;

/**
 * The frame that brings a browser holding `held` (null: nothing yet) to `latest`: the whole list, a
 * {@link SessionsPatch}, or null when nothing changed. Returns the list the browser holds once the frame is applied.
 * Entries are compared by their JSON; a list with duplicate ids always goes whole.
 */
export function sessionListFrame(
	machine: string,
	held: HeldSessionList | null,
	latest: readonly GatewaySessionInfo[],
): { frame: string | null; held: HeldSessionList } {
	const next = new Map<string, string>();
	for (const info of latest) next.set(info.id, JSON.stringify(info));
	const m = JSON.stringify(machine);
	if (held === null || next.size !== latest.length) {
		const entries = latest.map(info => next.get(info.id)!);
		return { frame: `{"t":"sessions","m":${m},"sessions":[${entries.join(",")}]}`, held: next };
	}
	const upsert: string[] = [];
	for (const [id, json] of next) if (held.get(id) !== json) upsert.push(json);
	const remove: string[] = [];
	const kept: string[] = [];
	for (const id of held.keys()) {
		if (next.has(id)) kept.push(id);
		else remove.push(id);
	}
	const ids = [...next.keys()];
	const reordered = kept.length !== ids.length || kept.some((id, i) => id !== ids[i]);
	if (upsert.length === 0 && remove.length === 0 && !reordered) return { frame: null, held };
	const order = reordered ? `,"order":${JSON.stringify(ids)}` : "";
	return {
		frame: `{"t":"sessions.patch","m":${m},"upsert":[${upsert.join(",")}],"remove":${JSON.stringify(remove)}${order}}`,
		held: next,
	};
}

/** Applies a {@link SessionsPatch} to the list it was computed against. Unchanged entries keep their identity. */
export function applySessionsPatch(
	list: readonly GatewaySessionInfo[],
	patch: Pick<SessionsPatch, "upsert" | "remove" | "order">,
): GatewaySessionInfo[] {
	const byId = new Map(list.map(info => [info.id, info]));
	for (const id of patch.remove) byId.delete(id);
	for (const info of patch.upsert) byId.set(info.id, info);
	return patch.order ? patch.order.flatMap(id => byId.get(id) ?? []) : [...byId.values()];
}

/**
 * Query parameter of the browser WebSocket URL: this client says what it already holds of the session lists
 * ({@link SessionsHaveMessage}) as soon as the socket opens, and the gateway sends no list before that.
 */
export const SESSIONS_HAVE_PARAM = "have";

/** Most buckets a {@link SessionListDigest} may have. */
export const MAX_SESSION_BUCKETS = 2048;
const MIN_SESSION_BUCKETS = 16;
/** Entries per bucket aimed at: a changed entry costs its bucket's entries again, a bucket costs its digest every connect. */
const ENTRIES_PER_BUCKET = 4;

/**
 * One machine's session list as a browser kept it (from its previous socket, or from an earlier page load), small
 * enough to send first on a slow link: a few bytes per entry instead of the entries.
 */
export interface SessionListDigest {
	m: string;
	/**
	 * The entries' JSON, digested per bucket regardless of order; an entry is in bucket `hash(id) % buckets.length`.
	 * Empty string: an empty bucket.
	 */
	buckets: string[];
	/** Digest of the ids in list order. */
	order: string;
}

/** What the browser holds of each machine's session list when its socket opens; lists not named are held not at all. */
export interface SessionsHaveMessage {
	t: "sessions.have";
	reqId: string;
	lists: SessionListDigest[];
}

/** A `sessions.sync` frame: brings the list a browser described in `sessions.have` to the current one. */
export interface SessionsSync {
	t: "sessions.sync";
	m: string;
	/** The number of buckets of the browser's digest, which `buckets` indexes. */
	of: number;
	/** Buckets that differ: the browser drops its entries of these, `upsert` holds all they contain now. */
	buckets: number[];
	upsert: GatewaySessionInfo[];
	/** The list order, each position as an index into the resulting ids sorted ascending; absent when the order the browser holds stands. */
	order?: number[];
}

/** cyrb53's two 32-bit halves: not cryptographic, but two lists that differ do not share a digest by accident. */
function hash(text: string): [number, number] {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ code, 2654435761);
		h2 = Math.imul(h2 ^ code, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return [h1 >>> 0, h2 >>> 0];
}

const bucketOf = (id: string, count: number): number => hash(id)[0] % count;

function digest(entries: Iterable<[id: string, json: string]>, count: number): Omit<SessionListDigest, "m"> {
	// Per bucket: how many entries, and the XOR of their hashes (the order within a bucket does not matter).
	const sums = new Uint32Array(count * 3);
	const ids: string[] = [];
	for (const [id, json] of entries) {
		const at = bucketOf(id, count) * 3;
		const [a, b] = hash(json);
		sums[at]!++;
		sums[at + 1]! ^= a;
		sums[at + 2]! ^= b;
		ids.push(id);
	}
	const buckets = Array.from({ length: count }, (_, i) =>
		sums[i * 3] === 0 ? "" : `${sums[i * 3]}.${sums[i * 3 + 1]!.toString(36)}.${sums[i * 3 + 2]!.toString(36)}`,
	);
	const [a, b] = hash(ids.join("\n"));
	return { buckets, order: `${a.toString(36)}.${b.toString(36)}` };
}

/** Describes the list a browser holds. Entries are digested by their JSON, as the gateway compares them. */
export function digestSessionList(machine: string, list: readonly GatewaySessionInfo[]): SessionListDigest {
	const count = Math.max(
		MIN_SESSION_BUCKETS,
		Math.min(MAX_SESSION_BUCKETS, Math.ceil(list.length / ENTRIES_PER_BUCKET)),
	);
	return {
		m: machine,
		...digest(
			list.map(info => [info.id, JSON.stringify(info)] as [string, string]),
			count,
		),
	};
}

/**
 * The frame that brings a browser holding the list `have` describes to `latest`: a {@link SessionsSync}, or null as
 * the frame when it holds exactly that. Returns null when the list cannot go this way (duplicate ids: it goes whole).
 */
export function sessionListSyncFrame(
	have: SessionListDigest,
	latest: readonly GatewaySessionInfo[],
): { frame: string | null; held: HeldSessionList } | null {
	const next = new Map<string, string>();
	for (const info of latest) next.set(info.id, JSON.stringify(info));
	const count = have.buckets.length;
	if (next.size !== latest.length || count === 0) return null;
	const mine = digest(next, count);
	const stale = new Set<number>();
	for (let i = 0; i < count; i++) if (mine.buckets[i] !== have.buckets[i]) stale.add(i);
	const reordered = mine.order !== have.order;
	if (stale.size === 0 && !reordered) return { frame: null, held: next };
	const upsert: string[] = [];
	for (const [id, json] of next) if (stale.has(bucketOf(id, count))) upsert.push(json);
	let order = "";
	if (reordered) {
		const rank = new Map([...next.keys()].sort().map((id, i) => [id, i]));
		order = `,"order":[${[...next.keys()].map(id => rank.get(id)).join(",")}]`;
	}
	return {
		frame: `{"t":"sessions.sync","m":${JSON.stringify(have.m)},"of":${count},"buckets":[${[...stale].join(",")}],"upsert":[${upsert.join(",")}]${order}}`,
		held: next,
	};
}

/** Applies a {@link SessionsSync} to the list its `sessions.have` described. Unchanged entries keep their identity. */
export function applySessionsSync(
	list: readonly GatewaySessionInfo[],
	sync: Pick<SessionsSync, "of" | "buckets" | "upsert" | "order">,
): GatewaySessionInfo[] {
	const stale = new Set(sync.buckets);
	const fresh = new Map(sync.upsert.map(info => [info.id, info]));
	// Without an order the ids are the same: the entries of the differing buckets are replaced where they stand.
	if (!sync.order)
		return list.flatMap(info => (stale.has(bucketOf(info.id, sync.of)) ? (fresh.get(info.id) ?? []) : info));
	const byId = new Map<string, GatewaySessionInfo>();
	for (const info of list) if (!stale.has(bucketOf(info.id, sync.of))) byId.set(info.id, info);
	for (const [id, info] of fresh) byId.set(id, info);
	const sorted = [...byId.keys()].sort();
	return sync.order.flatMap(index => byId.get(sorted[index] ?? "") ?? []);
}
