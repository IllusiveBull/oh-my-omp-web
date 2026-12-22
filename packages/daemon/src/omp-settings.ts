import { isRecord } from "@oh-my-pi/pi-utils";
import type { OmpSettingWire } from "@omp-web/protocol";
import type { RunConfig } from "./model-roles";

/** omp's settings menu over `omp config`, so values, layering and validation are those of the omp that runs the sessions. */
export interface SettingsStore {
	/** The menu's settings with their effective values in `cwd`. */
	list(cwd: string): Promise<OmpSettingWire[]>;
	/** Writes `value` to the global settings, or removes the key there (null). */
	write(cwd: string, key: string, value: string | null): Promise<{ value?: unknown; warning?: string }>;
}

const OVERRIDDEN: Record<string, string> = {
	project: "this project's settings",
	overlay: "a --config overlay",
	runtime: "a runtime override",
};

function shadowWarning(result: Record<string, unknown>): string | undefined {
	const { overriddenBy, fallbackEnv } = result;
	if (typeof overriddenBy === "string") {
		return `Saved to the global settings, but ${OVERRIDDEN[overriddenBy] ?? `$${overriddenBy}`} override it here.`;
	}
	return typeof fallbackEnv === "string" ? `While this is blank, $${fallbackEnv} is used.` : undefined;
}

export function ompSettings(run: RunConfig): SettingsStore {
	/**
	 * The menu's metadata (tabs, labels, choices), which `omp config` does not print. Loaded on first use: it pulls in
	 * much of omp.
	 */
	const menu = async () => {
		const [{ orderedSettings }, { SETTING_TABS, TAB_GROUPS }] = await Promise.all([
			import("@oh-my-pi/pi-coding-agent/config/all-settings"),
			import("@oh-my-pi/pi-coding-agent/config/settings-defs"),
		]);
		const place = (setting: { ui?: { tab: string; group?: string } }): number => {
			const tab = SETTING_TABS.findIndex(name => name === setting.ui!.tab);
			const groups = TAB_GROUPS[SETTING_TABS[tab]!] ?? [];
			return tab * 1000 + (setting.ui!.group === undefined ? 0 : groups.indexOf(setting.ui!.group) + 1);
		};
		return orderedSettings()
			.filter(setting => setting.ui !== undefined)
			.toSorted((a, b) => place(a) - place(b));
	};

	return {
		async list(cwd) {
			const [settings, listed] = await Promise.all([menu(), run(["list"], cwd)]);
			if (!isRecord(listed)) throw new Error("omp config list printed no settings");
			return settings.flatMap((setting): OmpSettingWire[] => {
				const entry = listed[setting.id];
				// The installed omp may not know a setting this daemon's omp sources do.
				if (!isRecord(entry)) return [];
				const ui = setting.ui!;
				const credential = setting.isCredential || ui.secret === true;
				const options = Array.isArray(ui.options)
					? ui.options.map(({ value, label, description }) => ({ value, label, description }))
					: setting.enumValues?.map(value => ({ value, label: value }));
				return [
					{
						id: setting.id,
						tab: ui.tab,
						group: ui.group,
						label: ui.label,
						description: ui.description,
						warning: ui.warning,
						type: setting.type,
						options,
						...(credential
							? { credential: entry.redacted === true || Boolean(entry.value) }
							: { value: entry.value }),
					},
				];
			});
		},

		async write(cwd, key, value) {
			const setting = (await menu()).find(s => s.id === key);
			if (!setting) throw new Error(`${key} is not in omp's settings menu`);
			if (setting.isCredential || setting.ui?.secret) {
				throw new Error(`${key} is a credential: set it on the machine with \`omp config set\``);
			}
			// `--`: a value may start with a dash.
			const result = await run(value === null ? ["reset", key] : ["set", key, "--", value], cwd);
			const effective = await run(["get", key], cwd);
			const warning = isRecord(result) ? shadowWarning(result) : undefined;
			return {
				...(isRecord(effective) ? { value: effective.value } : {}),
				...(warning ? { warning } : {}),
			};
		},
	};
}
