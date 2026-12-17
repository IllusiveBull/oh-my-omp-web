import { describe, expect, test } from "bun:test";
import { ompModelRoles } from "../src/model-roles";

/** Fakes `omp config … --json`: an effective view (global layer plus `project`) and a writable global layer. */
function fakeConfig(
	global: Record<string, string>,
	project: Record<string, string> = {},
	globalFallbacks: Record<string, string[]> = {},
	projectFallbacks: Record<string, string[]> = {},
	globalPresets: Record<string, unknown> = {},
	projectPresets: Record<string, unknown> = {},
) {
	const calls: string[][] = [];
	const run = async (args: string[]): Promise<unknown> => {
		calls.push(args);
		if (args[0] === "get" && args[1] === "modelRoles") return { key: "modelRoles", value: { ...global, ...project } };
		if (args[0] === "get" && args[1] === "cycleOrder")
			return { key: "cycleOrder", value: ["smol", "default", "fav"] };
		if (args[0] === "get" && args[1] === "retry.fallbackChains")
			return { key: "retry.fallbackChains", value: { ...globalFallbacks, ...projectFallbacks } };
		if (args[0] === "get" && args[1] === "modelPresets")
			return { key: "modelPresets", value: { ...globalPresets, ...projectPresets } };
		if (args[0] === "list")
			return {
				modelRoles: { value: { ...global } },
				"retry.fallbackChains": { value: { ...globalFallbacks } },
				modelPresets: { value: structuredClone(globalPresets) },
				theme: { value: "x" },
			};
		if (args[0] === "set" && args[1] === "modelPresets") {
			for (const key of Object.keys(globalPresets)) delete globalPresets[key];
			Object.assign(globalPresets, JSON.parse(args[2]!));
			return { key: "modelPresets", value: globalPresets };
		}
		if (args[0] === "set" && args[1] === "modelRoles") {
			for (const key of Object.keys(global)) delete global[key];
			Object.assign(global, JSON.parse(args[2]!));
			return { key: "modelRoles", value: global };
		}
		if (args[0] === "set" && args[1] === "retry.fallbackChains") {
			for (const key of Object.keys(globalFallbacks)) delete globalFallbacks[key];
			Object.assign(globalFallbacks, JSON.parse(args[2]!));
			return { key: "retry.fallbackChains", value: globalFallbacks };
		}
		throw new Error(`unexpected ${args.join(" ")}`);
	};
	return { calls, store: ompModelRoles(run), globalPresets };
}

describe("ompModelRoles", () => {
	test("lists the hub's chat roles with omp's names, then custom roles from the cycle order and assignments", async () => {
		const { store } = fakeConfig({ default: "a/big:high", smol: "a/small", mine: "b/x" });
		const { roles, cycle } = await store.read("/w");
		expect(roles.slice(0, 3)).toEqual([
			{ id: "default", name: "Default", color: "success", selector: "a/big:high" },
			{ id: "smol", name: "Fast", color: "warning", selector: "a/small" },
			{ id: "slow", name: "Thinking", color: "accent", selector: undefined },
		]);
		const ids = roles.map(r => r.id);
		expect(ids).not.toContain("image"); // a non-chat kind
		expect(ids.slice(-2)).toEqual(["fav", "mine"]);
		expect(cycle).toEqual(["smol", "default", "fav"]);
	});

	test("writes the global layer's own roles back with one role changed or removed", async () => {
		const global: Record<string, string> = { default: "a/big", smol: "a/small" };
		const { store, calls } = fakeConfig(global, { plan: "p/only-here" });
		expect(await store.write("/w", "smol", "a/tiny:low")).toBeUndefined();
		expect(global).toEqual({ default: "a/big", smol: "a/tiny:low" }); // project's `plan` not copied in
		expect(await store.write("/w", "default", null)).toBeUndefined();
		expect(global).toEqual({ smol: "a/tiny:low" });
		expect(calls.filter(c => c[0] === "set")).toHaveLength(2);
	});

	test("warns when the session's project still decides the role", async () => {
		const { store } = fakeConfig({}, { plan: "p/only-here" });
		expect(await store.write("/w", "plan", "a/big")).toContain("in this project plan is p/only-here");
	});

	test("reads and writes retry.fallbackChains on the global layer without copying project chains", async () => {
		const globalFallbacks: Record<string, string[]> = { default: ["openai-codex/gpt-6.2-sol"] };
		const { store, calls } = fakeConfig({}, {}, globalFallbacks, { "google/*": ["openrouter/google/*"] });
		const first = await store.read("/w");
		expect(first.fallbackChains).toEqual({
			default: ["openai-codex/gpt-6.2-sol"],
			"google/*": ["openrouter/google/*"],
		});

		expect(
			await store.writeFallbackChain("/w", "default", [
				"openai-codex/gpt-6.2-sol:high",
				"anthropic/claude:medium",
				"openai-codex/gpt-6.2-sol:high",
			]),
		).toBeUndefined();
		expect(globalFallbacks).toEqual({
			default: ["openai-codex/gpt-6.2-sol:high", "anthropic/claude:medium"],
		});

		expect(await store.writeFallbackChain("/w", "default", [])).toBeUndefined();
		expect(globalFallbacks).toEqual({});
		expect(calls.filter(c => c[0] === "set" && c[1] === "retry.fallbackChains")).toHaveLength(2);
	});

	test("warns when the session's project still decides a fallback chain", async () => {
		const { store } = fakeConfig({}, {}, {}, { default: ["p/fallback"] });
		expect(await store.writeFallbackChain("/w", "default", ["a/other"])).toContain(
			"in this project default fallbacks are p/fallback",
		);
	});

	test("reads presets' roles and edits one role in the global preset entry, keeping its other fields", async () => {
		const { store, globalPresets, calls } = fakeConfig(
			{ default: "a/big" },
			{},
			{},
			{},
			{
				fast: { modelRoles: { default: "a/small", slow: null }, defaultThinkingLevel: "low" },
				broken: "x",
				gone: null,
			},
		);
		expect((await store.read("/w")).presets).toEqual({ fast: { default: "a/small", slow: null } });
		expect(await store.writePresetRole("/w", "fast", "smol", "b/x:high")).toBeUndefined();
		expect(await store.writePresetRole("/w", "fast", "default", null)).toBeUndefined();
		expect(globalPresets.fast).toEqual({
			modelRoles: { default: null, slow: null, smol: "b/x:high" },
			defaultThinkingLevel: "low",
		});
		expect(globalPresets.broken).toBe("x"); // other entries are written back untouched
		expect((await store.read("/w")).presets?.fast).toEqual({ default: null, slow: null, smol: "b/x:high" });
		expect(calls.filter(c => c[0] === "set" && c[1] === "modelPresets")).toHaveLength(2);
		await expect(store.writePresetRole("/w", "nope", "smol", "b/x")).rejects.toThrow(/does not exist/);
	});

	test("a preset only the project defines starts its global entry from it, with a warning that the project wins", async () => {
		const project = { team: { modelRoles: { default: "p/model" } } };
		const { store, globalPresets } = fakeConfig({}, {}, {}, {}, {}, project);
		expect(await store.writePresetRole("/w", "team", "smol", "a/small")).toContain(
			"in this project its smol is unset",
		);
		expect(globalPresets.team).toEqual({ modelRoles: { default: "p/model", smol: "a/small" } });
	});

	test("caches reads per cwd within TTL, deduplicates concurrent reads, and invalidates on write", async () => {
		let clock = 1_000;
		const global: Record<string, string> = { default: "a/big", smol: "a/small" };
		const globalFallbacks: Record<string, string[]> = { default: ["b/fallback"] };
		const calls: string[][] = [];
		const gate = Promise.withResolvers<void>();
		let gated = true;
		const run = async (args: string[]): Promise<unknown> => {
			calls.push(args);
			if (gated) await gate.promise;
			if (args[0] === "get" && args[1] === "modelRoles") return { key: "modelRoles", value: { ...global } };
			if (args[0] === "get" && args[1] === "cycleOrder") return { key: "cycleOrder", value: ["smol", "default"] };
			if (args[0] === "get" && args[1] === "retry.fallbackChains")
				return { key: "retry.fallbackChains", value: { ...globalFallbacks } };
			if (args[0] === "get" && args[1] === "modelPresets") return { key: "modelPresets", value: {} };
			if (args[0] === "list")
				return { modelRoles: { value: { ...global } }, "retry.fallbackChains": { value: { ...globalFallbacks } } };
			if (args[0] === "set" && args[1] === "modelRoles") {
				for (const key of Object.keys(global)) delete global[key];
				Object.assign(global, JSON.parse(args[2]!));
				return { key: "modelRoles", value: global };
			}
			if (args[0] === "set" && args[1] === "retry.fallbackChains") {
				for (const key of Object.keys(globalFallbacks)) delete globalFallbacks[key];
				Object.assign(globalFallbacks, JSON.parse(args[2]!));
				return { key: "retry.fallbackChains", value: globalFallbacks };
			}
			throw new Error(`unexpected ${args.join(" ")}`);
		};
		const store = ompModelRoles(run, { ttlMs: 10_000, now: () => clock });

		// Concurrent reads for the same cwd share a single batch of `omp config get` calls.
		const p1 = store.read("/w");
		const p2 = store.read("/w");
		gate.resolve();
		gated = false;
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1).toEqual(r2);
		expect(calls.filter(c => c[0] === "get")).toHaveLength(4);

		// Subsequent read within TTL hits the cache without spawning `omp config`.
		clock += 5_000;
		const r3 = await store.read("/w");
		expect(r3).toEqual(r1);
		expect(calls.filter(c => c[0] === "get")).toHaveLength(4);

		// Writing invalidates the cache immediately.
		await store.write("/w", "smol", "a/tiny");
		const getsAfterWrite = calls.filter(c => c[0] === "get").length;
		const r4 = await store.read("/w");
		expect(r4.roles.find(r => r.id === "smol")?.selector).toBe("a/tiny");
		expect(calls.filter(c => c[0] === "get").length).toBe(getsAfterWrite + 4);

		// Writing a fallback chain invalidates the cache immediately too.
		await store.writeFallbackChain("/w", "default", ["c/new"]);
		const getsAfterFallbackWrite = calls.filter(c => c[0] === "get").length;
		const r5 = await store.read("/w");
		expect(r5.fallbackChains?.default).toEqual(["c/new"]);
		expect(calls.filter(c => c[0] === "get").length).toBe(getsAfterFallbackWrite + 4);

		// After TTL expires, read refreshes again.
		clock += 10_000;
		await store.read("/w");
		expect(calls.filter(c => c[0] === "get").length).toBe(getsAfterFallbackWrite + 8);
	});
});
