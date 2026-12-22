import { isRecord } from "@oh-my-pi/pi-utils";
import type { ModelRolesWire } from "@omp-web/protocol";

/**
 * Model role assignments (`modelRoles` in omp's settings: role → `provider/id[:thinking]`), read and written through the
 * omp binary's own `omp config`, so the format and the layering (global `config.yml`, project settings) are those of
 * the omp that runs the sessions. Running omp processes watch their config files and pick a change up by themselves.
 */
export interface ModelRoleStore {
	/** The roles the terminal UI's model hub lists, with what each is set to as seen from `cwd`. */
	read(cwd: string): Promise<ModelRolesWire>;
	/**
	 * Sets (`selector`) or clears (null) a role in the global settings, like the terminal UI's hub does by default.
	 * Returns a warning when another layer still decides the effective value in `cwd`.
	 */
	write(cwd: string, role: string, selector: string | null): Promise<string | undefined>;
	/**
	 * Replaces the `retry.fallbackChains` entry for `key` (a role name, `provider/id`, or `provider/*`) in the global
	 * settings; an empty `chain` clears the key. Returns a warning when another layer still decides it in `cwd`.
	 */
	writeFallbackChain(cwd: string, key: string, chain: string[]): Promise<string | undefined>;
	/**
	 * Sets (`selector`) or unsets (null) a role in the global entry of model preset `preset` (`modelPresets.<preset>`).
	 * Returns a warning when another layer still decides the preset in `cwd`.
	 */
	writePresetRole(cwd: string, preset: string, role: string, selector: string | null): Promise<string | undefined>;
}

export type RunConfig = (args: string[], cwd: string) => Promise<unknown>;

/** `omp config <args> --json`, parsed. Throws with omp's message when it fails. */
export function ompConfigRunner(ompPath: string, env: () => Record<string, string>): RunConfig {
	return async (args, cwd) => {
		// Behind the action, not at the end: a value after `--` would swallow it.
		const proc = Bun.spawn([ompPath, "config", args[0]!, "--json", ...args.slice(1)], {
			cwd,
			env: { ...Bun.env, ...env() },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`omp config ${args[0]} failed: ${(err.trim() || out.trim()).slice(0, 500)}`);
		try {
			return JSON.parse(out);
		} catch {
			throw new Error(`omp config ${args[0]} printed non-JSON output: ${out.slice(0, 200)}`);
		}
	};
}

function stringRecord(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (isRecord(value)) for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
	return out;
}

function stringArrayRecord(value: unknown): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	if (isRecord(value)) {
		for (const [k, v] of Object.entries(value)) {
			if (!Array.isArray(v)) continue;
			const entries = v.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
			if (entries.length > 0) out[k] = entries;
		}
	}
	return out;
}

/** `modelPresets` → preset name → its `modelRoles` (`null` unsets a role); malformed and tombstoned entries dropped. */
function presetRoles(value: unknown): Record<string, Record<string, string | null>> {
	const out: Record<string, Record<string, string | null>> = {};
	if (!isRecord(value)) return out;
	for (const [name, preset] of Object.entries(value)) {
		if (!isRecord(preset)) continue;
		const roles: Record<string, string | null> = {};
		if (isRecord(preset.modelRoles)) {
			for (const [role, selector] of Object.entries(preset.modelRoles)) {
				if (selector === null || (typeof selector === "string" && selector.trim() !== "")) roles[role] = selector;
			}
		}
		out[name] = roles;
	}
	return out;
}

/** `omp config get <key> --json` → its `value`. */
async function getValue(run: RunConfig, key: string, cwd: string): Promise<unknown> {
	const result = await run(["get", key], cwd);
	return isRecord(result) ? result.value : undefined;
}

const DEFAULT_ROLES_TTL_MS = 30_000;

export interface OmpModelRolesOptions {
	/** How long a `read(cwd)` result is cached before re-querying `omp config` (default 30 s). */
	ttlMs?: number;
	now?: () => number;
}

export function ompModelRoles(run: RunConfig, options: OmpModelRolesOptions = {}): ModelRoleStore {
	const ttlMs = options.ttlMs ?? DEFAULT_ROLES_TTL_MS;
	const now = options.now ?? Date.now;
	const cache = new Map<string, { value: ModelRolesWire; expiresAt: number }>();
	const inflight = new Map<string, Promise<ModelRolesWire>>();
	let generation = 0;

	const fetchRoles = async (cwd: string): Promise<ModelRolesWire> => {
		const [assigned, cycle, fallbackChains, presets, { MODEL_ROLE_IDS, MODEL_ROLES }] = await Promise.all([
			getValue(run, "modelRoles", cwd).then(stringRecord),
			getValue(run, "cycleOrder", cwd),
			getValue(run, "retry.fallbackChains", cwd).then(stringArrayRecord),
			getValue(run, "modelPresets", cwd).then(presetRoles),
			// Names and sections of the built-in roles; loaded on first use only.
			import("@oh-my-pi/pi-coding-agent/config/model-roles"),
		]);
		// As the hub orders them: built-in chat roles, then roles only the cycle order or an assignment names. The
		// non-chat kinds (image, web search, speech, …) take models the session's model list does not carry.
		const ids: string[] = MODEL_ROLE_IDS.filter(id => MODEL_ROLES[id].section === "chat" && !MODEL_ROLES[id].hidden);
		const builtIn = new Set<string>(MODEL_ROLE_IDS);
		const extra = [
			...(Array.isArray(cycle) ? cycle : []),
			...Object.keys(assigned),
			...Object.keys(fallbackChains).filter(key => !key.includes("/")),
		];
		for (const id of extra) if (typeof id === "string" && !builtIn.has(id) && !ids.includes(id)) ids.push(id);
		const names: Record<string, string> = Object.fromEntries(MODEL_ROLE_IDS.map(id => [id, MODEL_ROLES[id].name]));
		const colors: Record<string, string> = Object.fromEntries(
			MODEL_ROLE_IDS.flatMap(id => (MODEL_ROLES[id].color ? [[id, MODEL_ROLES[id].color]] : [])),
		);
		return {
			roles: ids.map(id => ({ id, name: names[id] ?? id, color: colors[id], selector: assigned[id] })),
			cycle: Array.isArray(cycle) ? cycle.filter((id): id is string => typeof id === "string") : [],
			fallbackChains,
			presets,
		};
	};

	return {
		read(cwd) {
			const cached = cache.get(cwd);
			if (cached && now() < cached.expiresAt) return Promise.resolve(cached.value);
			const existing = inflight.get(cwd);
			if (existing) return existing;
			const gen = generation;
			const pending = fetchRoles(cwd)
				.then(value => {
					if (generation === gen && ttlMs > 0) cache.set(cwd, { value, expiresAt: now() + ttlMs });
					return value;
				})
				.finally(() => {
					if (inflight.get(cwd) === pending) inflight.delete(cwd);
				});
			inflight.set(cwd, pending);
			return pending;
		},

		async write(cwd, role, selector) {
			// Read-modify-write of the global layer's own value, so roles set in other layers are not copied into it.
			const layer = await run(["list", "--scope", "global"], cwd);
			const entry = isRecord(layer) ? layer.modelRoles : undefined;
			const roles = stringRecord(isRecord(entry) ? entry.value : undefined);
			if (selector === null) delete roles[role];
			else roles[role] = selector;
			await run(["set", "modelRoles", JSON.stringify(roles)], cwd);
			generation++;
			cache.clear();
			inflight.clear();
			const effective = stringRecord(await getValue(run, "modelRoles", cwd))[role];
			if (effective === (selector ?? undefined)) return undefined;
			return `Saved to the global settings, but in this project ${role} is ${effective ?? "unset"} (project settings or a --config overlay decide it).`;
		},

		async writeFallbackChain(cwd, key, chain) {
			// Read-modify-write of the global layer's own value, so chains set in other layers are not copied into it.
			const layer = await run(["list", "--scope", "global"], cwd);
			const entry = isRecord(layer) ? layer["retry.fallbackChains"] : undefined;
			const chains = stringArrayRecord(isRecord(entry) ? entry.value : undefined);
			const cleaned = [...new Set(chain.map(s => s.trim()).filter(Boolean))];
			if (cleaned.length === 0) delete chains[key];
			else chains[key] = cleaned;
			await run(["set", "retry.fallbackChains", JSON.stringify(chains)], cwd);
			generation++;
			cache.clear();
			inflight.clear();
			const effective = stringArrayRecord(await getValue(run, "retry.fallbackChains", cwd))[key] ?? [];
			const same = effective.length === cleaned.length && effective.every((v, i) => v === cleaned[i]);
			if (same) return undefined;
			return `Saved to the global settings, but in this project ${key} fallbacks are ${effective.length > 0 ? effective.join(" → ") : "unset"} (project settings or a --config overlay decide it).`;
		},

		async writePresetRole(cwd, preset, role, selector) {
			// Read-modify-write of the global layer's own presets, so presets set in other layers are not copied into it.
			const layer = await run(["list", "--scope", "global"], cwd);
			const entry = isRecord(layer) ? layer.modelPresets : undefined;
			const presets: Record<string, unknown> = isRecord(entry) && isRecord(entry.value) ? { ...entry.value } : {};
			let own = presets[preset];
			if (!isRecord(own)) {
				// Only another layer defines it: start the global entry from what the preset is now.
				const effective = await getValue(run, "modelPresets", cwd);
				own = isRecord(effective) ? effective[preset] : undefined;
				if (!isRecord(own)) throw new Error(`Model preset "${preset}" does not exist.`);
			}
			const modelRoles = isRecord(own.modelRoles) ? { ...own.modelRoles } : {};
			modelRoles[role] = selector;
			presets[preset] = { ...own, modelRoles };
			await run(["set", "modelPresets", JSON.stringify(presets)], cwd);
			generation++;
			cache.clear();
			inflight.clear();
			const effective = presetRoles(await getValue(run, "modelPresets", cwd))[preset];
			if (effective && effective[role] === selector) return undefined;
			return `Saved to preset ${preset} in the global settings, but in this project its ${role} is ${effective?.[role] ?? "unset"} (project settings or a --config overlay decide it).`;
		},
	};
}
