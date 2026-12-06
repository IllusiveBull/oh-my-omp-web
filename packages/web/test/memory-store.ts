import type { KeyValueStore } from "../src/lib/local-cache";

/** IndexedDB's contract in memory: values are structured clones, never the caller's objects. */
export function memoryStore(): KeyValueStore & { data: Map<string, unknown> } {
	const data = new Map<string, unknown>();
	return {
		data,
		get: async key => structuredClone(data.get(key)),
		set: async (key, value) => void data.set(key, structuredClone(value)),
		delete: async key => void data.delete(key),
		clear: async () => data.clear(),
	};
}
