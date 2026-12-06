import { describe, expect, test } from "bun:test";
import { type KeyValueStore, LocalCache } from "../src/lib/local-cache";
import { memoryStore } from "./memory-store";

describe("LocalCache", () => {
	test("reads back what the same build wrote and drops everything another build wrote", async () => {
		const kv = memoryStore();
		const first = new LocalCache(kv, "build-1");
		first.touch("lists", () => ({ machines: ["m1"] }));
		await first.flush();
		expect(await new LocalCache(kv, "build-1").load("lists")).toEqual({ machines: ["m1"] });

		const next = new LocalCache(kv, "build-2");
		expect(await next.load("lists")).toBeNull();
		expect([...kv.data.keys()]).toEqual(["build"]);
	});

	test("changes are written together after the delay, each key once with its latest value", async () => {
		const kv = memoryStore();
		const sets: string[] = [];
		const written = Promise.withResolvers<void>();
		const counted: KeyValueStore = {
			...kv,
			set: async (key, value) => {
				sets.push(key);
				await kv.set(key, value);
				if (key === "a") written.resolve();
			},
		};
		const cache = new LocalCache(counted, "b", { delayMs: 1 });
		await cache.load("x"); // the build marker is written first
		sets.length = 0;
		let value = 1;
		cache.touch("a", () => value);
		cache.touch("a", () => value * 10);
		cache.touch("skipped", () => undefined);
		value = 2;
		expect(kv.data.has("a")).toBe(false);
		await written.promise; // the cache's own timer writes it: nothing here flushes
		expect(kv.data.get("a")).toBe(20);
		expect(sets).toEqual(["a"]);
	});

	test("keeps only the most recently written keys of the bounded group", async () => {
		const kv = memoryStore();
		const cache = new LocalCache(kv, "b", { recent: { prefix: "session:", max: 2 } });
		const write = async (key: string): Promise<void> => {
			cache.touch(key, () => key);
			await cache.flush();
		};
		await write("session:a");
		await write("session:b");
		await write("lists");
		await write("session:a"); // written again: now newer than b
		await write("session:c");
		expect([...kv.data.keys()].filter(k => k.startsWith("session:")).sort()).toEqual(["session:a", "session:c"]);
		expect(kv.data.has("lists")).toBe(true);
	});

	test("clear forgets stored and pending values", async () => {
		const kv = memoryStore();
		const cache = new LocalCache(kv, "b");
		cache.touch("stored", () => 1);
		await cache.flush();
		cache.touch("pending", () => 2);
		await cache.clear();
		await cache.flush();
		expect(kv.data.size).toBe(0);
	});

	test("storage that fails reads as empty and never throws into the app", async () => {
		const broken: KeyValueStore = {
			get: async () => {
				throw new Error("no storage");
			},
			set: async () => {
				throw new Error("no storage");
			},
			delete: async () => {},
			clear: async () => {},
		};
		const cache = new LocalCache(broken, "b");
		expect(await cache.load("lists")).toBeNull();
		cache.touch("lists", () => 1);
		await cache.flush();
		await cache.clear();
	});
});
