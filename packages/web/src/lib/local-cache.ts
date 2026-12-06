/**
 * What the app last showed, kept on the device so the next page load paints it before the gateway has answered: the
 * machine and session lists, and the transcripts of the sessions opened most recently. Nothing here is authoritative;
 * the gateway's frames replace the lists and the daemon replays or re-snapshots each transcript from its saved position.
 */

/** Async key-value storage with structured-clone values: IndexedDB in the browser, a `Map` in tests. */
export interface KeyValueStore {
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
	delete(key: string): Promise<void>;
	clear(): Promise<void>;
}

export interface LocalCacheOptions {
	/** Writes are batched: a changed key is stored this long after its first change. Default 3 s. */
	delayMs?: number;
	/** Keys starting with `prefix` are kept for the `max` most recently written only. */
	recent?: { prefix: string; max: number };
}

const BUILD_KEY = "build";
const RECENT_KEY = "recent";

/**
 * Throttled writer and reader over a {@link KeyValueStore}. Values are tied to `build`: anything a different build
 * stored is dropped, so a saved value always has the shape this code wrote. Storage failures (private browsing, quota)
 * are swallowed: the cache then reads as empty and the app loads from the network as it would without it.
 */
export class LocalCache {
	readonly #kv: KeyValueStore;
	readonly #delayMs: number;
	readonly #recent: LocalCacheOptions["recent"];
	readonly #ready: Promise<boolean>;
	#dirty = new Map<string, () => unknown>();
	#timer: ReturnType<typeof setTimeout> | null = null;
	#writing: Promise<void> = Promise.resolve();

	constructor(kv: KeyValueStore, build: string, options: LocalCacheOptions = {}) {
		this.#kv = kv;
		this.#delayMs = options.delayMs ?? 3_000;
		this.#recent = options.recent;
		this.#ready = (async () => {
			if ((await kv.get(BUILD_KEY)) === build) return true;
			await kv.clear();
			await kv.set(BUILD_KEY, build);
			return true;
		})().catch(() => false);
	}

	/** The value stored under `key`, or null when there is none or storage does not work. */
	async load(key: string): Promise<unknown> {
		try {
			if (!(await this.#ready)) return null;
			return (await this.#kv.get(key)) ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * `key` changed: `read` is called when the batch is written and its result stored; `undefined` stores nothing. Only
	 * the latest `read` of a key counts.
	 */
	touch(key: string, read: () => unknown): void {
		this.#dirty.set(key, read);
		this.#timer ??= setTimeout(() => void this.flush(), this.#delayMs);
	}

	/** Writes every changed key now (the page is being hidden or closed). */
	flush(): Promise<void> {
		clearTimeout(this.#timer ?? undefined);
		this.#timer = null;
		const batch = this.#dirty;
		this.#dirty = new Map();
		if (batch.size > 0) this.#writing = this.#writing.then(() => this.#write(batch)).catch(() => {});
		return this.#writing;
	}

	/** Forgets everything stored and pending (the login is gone: its data must not stay on the device). */
	clear(): Promise<void> {
		clearTimeout(this.#timer ?? undefined);
		this.#timer = null;
		this.#dirty.clear();
		this.#writing = this.#writing.then(() => this.#kv.clear()).catch(() => {});
		return this.#writing;
	}

	async #write(batch: Map<string, () => unknown>): Promise<void> {
		if (!(await this.#ready)) return;
		const written: string[] = [];
		for (const [key, read] of batch) {
			const value = read();
			if (value === undefined) continue;
			await this.#kv.set(key, value);
			written.push(key);
		}
		const recent = this.#recent;
		const fresh = recent ? written.filter(key => key.startsWith(recent.prefix)) : [];
		if (!recent || fresh.length === 0) return;
		const stored = await this.#kv.get(RECENT_KEY);
		const before = Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : [];
		const order = [...fresh.reverse(), ...before.filter(key => !fresh.includes(key))];
		for (const key of order.slice(recent.max)) await this.#kv.delete(key);
		await this.#kv.set(RECENT_KEY, order.slice(0, recent.max));
	}
}

/** The browser's storage: one IndexedDB object store, opened on first use. */
export function indexedDbStore(name: string): KeyValueStore {
	const STORE = "kv";
	let opening: Promise<IDBDatabase> | null = null;
	const open = (): Promise<IDBDatabase> => {
		if (opening) return opening;
		const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
		const request = indexedDB.open(name, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error("IndexedDB failed to open"));
		opening = promise;
		return promise;
	};
	const run = async <T>(mode: IDBTransactionMode, start: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
		const tx = (await open()).transaction(STORE, mode);
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const request = start(tx.objectStore(STORE));
		// A write counts once its transaction committed; a read's result is final when the request succeeded.
		if (mode === "readonly") request.onsuccess = () => resolve(request.result);
		else tx.oncomplete = () => resolve(request.result);
		tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
		tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
		return promise;
	};
	return {
		get: key => run<unknown>("readonly", store => store.get(key)),
		set: async (key, value) => void (await run("readwrite", store => store.put(value, key))),
		delete: async key => void (await run("readwrite", store => store.delete(key))),
		clear: async () => void (await run("readwrite", store => store.clear())),
	};
}
