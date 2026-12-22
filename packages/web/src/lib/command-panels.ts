import type { GoalWire, SlashCommandWire } from "@omp-web/protocol";
import type { ClientRequest } from "../store/daemon-client";

/*
 * Windows for omp's slash commands. omp's RPC mode runs them as text (`/mcp list` prints lines), so a window is declared
 * here as data: the commands whose output it shows, how that output reads as rows, and the commands its buttons run.
 * `CommandPanel` draws every one of them. Output that does not read as rows is shown as it is.
 */

export interface PanelField {
	name: string;
	label: string;
	/** `text` unless given. */
	kind?: "text" | "textarea" | "number" | "select" | "checkbox";
	placeholder?: string;
	options?: readonly { value: string; label: string }[];
	required?: boolean;
}

/** What the user filled in, by field name; a checkbox is `"on"` or `""`. */
export type PanelValues = Readonly<Record<string, string>>;

export interface PanelAction {
	label: string;
	/** The slash command to run, or a request of its own. */
	run(values: PanelValues, sessionId: string): string | ClientRequest;
	/** Asked for before it runs. */
	fields?: readonly PanelField[];
	/** The question that must be answered first. */
	confirm?: string;
	danger?: boolean;
	primary?: boolean;
	/**
	 * `reload` (default): show what it printed and read the window's content again. `show`: only show what it printed.
	 * `close`: close the window at once; what it prints becomes a notice (long work, or work seen in the transcript).
	 */
	after?: "reload" | "show" | "close";
}

export interface PanelRow {
	key: string;
	title: string;
	detail?: string;
	badge?: string;
	/** The badge reads as on (green) or off (faint). */
	on?: boolean;
	actions?: readonly PanelAction[];
	/** A window inside this one, opened by a button of this label. */
	open?: { label: string; section: PanelSection };
}

export interface PanelSection {
	id: string;
	label: string;
	intro?: string;
	/** Commands whose output is the content, read when the section opens. */
	load?: readonly string[];
	/** Reads the output as rows; null: show the text itself. */
	rows?(outputs: readonly string[]): PanelRow[] | null;
	/** The text is Markdown. */
	markdown?: boolean;
	actions?: readonly PanelAction[];
}

export interface PanelSpec {
	title: string;
	sections: readonly PanelSection[];
	/** The section to open first (default: the first). */
	initial?: string;
}

const SCOPE: PanelField = {
	name: "scope",
	label: "Scope",
	kind: "select",
	options: [
		{ value: "project", label: "This project" },
		{ value: "user", label: "All projects" },
	],
};

const words = (...parts: (string | undefined)[]): string => parts.filter(Boolean).join(" ");
const slash = (command: string) => (): string => command;
const lines = (text: string): string[] => text.split("\n").filter(line => line.trim() !== "");

/** Rows out of the lines `read` understands; null when none does (an empty list, an error message). */
function rowsOf(text: string, read: (line: string) => PanelRow | null): PanelRow[] | null {
	const rows = lines(text).flatMap(line => read(line) ?? []);
	return rows.length > 0 ? rows : null;
}

/** `name | type | enabled | location [scope]` */
export function mcpRows(text: string): PanelRow[] | null {
	return rowsOf(text, line => {
		const m = /^(.+?) \| (\S+) \| (enabled|disabled) \| (.*) \[([^\]]+)\]$/.exec(line.trim());
		if (!m) return null;
		const [, name, type, state, where, scope] = m as unknown as [string, string, string, string, string, string];
		const on = state === "enabled";
		return {
			key: `${scope}/${name}`,
			title: name,
			detail: `${type} · ${where} · ${scope}`,
			badge: state,
			on,
			actions: [
				...(on
					? [
							{ label: "Test", run: slash(`/mcp test ${name}`), after: "show" as const },
							...(type === "stdio"
								? []
								: [
										{
											label: "Sign in again",
											run: slash(`/mcp reauth ${name}`),
											confirm: `This opens a browser on the session's machine to authorize ${name}.`,
											after: "show" as const,
										},
									]),
						]
					: []),
				{ label: on ? "Disable" : "Enable", run: slash(`/mcp ${on ? "disable" : "enable"} ${name}`) },
				...(scope === "user" || scope === "project"
					? [
							{
								label: "Remove",
								danger: true,
								confirm: `Remove ${name} from the ${scope} config?`,
								run: slash(`/mcp remove ${name} --scope ${scope}`),
							},
						]
					: []),
			],
		};
	});
}

/** `name | host | user | port [scope]` */
export function sshRows(text: string): PanelRow[] | null {
	return rowsOf(text, line => {
		const m = /^(.+?) \| (.+?) \| (.+?) \| (\d+) \[([^\]]+)\]$/.exec(line.trim());
		if (!m) return null;
		const [, name, host, user, port, scope] = m as unknown as [string, string, string, string, string, string];
		return {
			key: `${scope}/${name}`,
			title: name,
			detail: `${user === "-" ? "" : `${user}@`}${host}:${port} · ${scope}`,
			actions: [
				{
					label: "Remove",
					danger: true,
					confirm: `Remove ${name} from the ${scope} config?`,
					run: slash(`/ssh remove ${name} --scope ${scope}`),
				},
			],
		};
	});
}

/** `/plugins`: npm ones as `name@version (disabled)`, marketplace ones as `id vX (disabled) [scope] [shadowed]`. */
export function pluginRows(text: string): PanelRow[] | null {
	return rowsOf(text, line => {
		if (!line.startsWith("  ")) return null;
		const entry = line.trim();
		const on = !entry.includes(" (disabled)");
		const market = /^(\S+) v(\S+)(?: \(disabled\))? \[(user|project)\](.*)$/.exec(entry);
		const npm = market ? null : /^(@?[^@\s]+)@(\S+)/.exec(entry);
		const name = market?.[1] ?? npm?.[1];
		if (name === undefined) return null;
		const scope = market?.[3];
		return {
			key: `${scope ?? "npm"}/${name}`,
			title: name,
			detail: [market?.[2] ?? npm?.[2], scope ?? "npm", market?.[4]?.trim().replace(/^\[|\]$/g, "")]
				.filter(Boolean)
				.join(" · "),
			badge: on ? "enabled" : "disabled",
			on,
			actions: [
				{
					label: on ? "Disable" : "Enable",
					run: slash(words("/plugins", on ? "disable" : "enable", scope && `--scope ${scope}`, name)),
				},
			],
		};
	});
}

/** `  id [scope] [shadowed] (N entry)` */
export function installedRows(text: string): PanelRow[] | null {
	return rowsOf(text, line => {
		const m = /^ {2}(\S+@\S+) \[(user|project)\](.*)$/.exec(line);
		if (!m) return null;
		const [, id, scope] = m;
		return {
			key: `${scope}/${id}`,
			title: id!,
			detail: scope,
			actions: [
				{ label: "Upgrade", run: slash(`/marketplace upgrade --scope ${scope} ${id}`) },
				{
					label: "Uninstall",
					danger: true,
					confirm: `Uninstall ${id}?`,
					run: slash(`/marketplace uninstall --scope ${scope} ${id}`),
				},
			],
		};
	});
}

/** `  - name@version`, each with an indented description line below it. */
export function discoverRows(text: string, marketplace: string): PanelRow[] | null {
	const rows: PanelRow[] = [];
	for (const line of lines(text)) {
		const m = /^ {2}- (\S+?)(?:@(\S+))?$/.exec(line);
		if (m) {
			const name = m[1]!;
			rows.push({
				key: name,
				title: name,
				badge: m[2],
				actions: [
					{
						label: "Install",
						fields: [SCOPE],
						run: v => `/marketplace install --scope ${v.scope} ${name}@${marketplace}`,
					},
				],
			});
		} else if (line.startsWith("      ") && rows.length > 0) rows.at(-1)!.detail = line.trim();
	}
	return rows.length > 0 ? rows : null;
}

/** `  name  source` */
export function marketplaceRows(text: string): PanelRow[] | null {
	if (!text.startsWith("Marketplaces:")) return null;
	return rowsOf(text, line => {
		const m = /^ {2}(\S+) {2}(\S.*)$/.exec(line);
		if (!m) return null;
		const name = m[1]!;
		return {
			key: name,
			title: name,
			detail: m[2],
			open: {
				label: "Browse",
				section: {
					id: `discover:${name}`,
					label: name,
					load: [`/marketplace discover ${name}`],
					rows: ([out]) => discoverRows(out!, name),
				},
			},
			actions: [
				{ label: "Update", run: slash(`/marketplace update ${name}`) },
				{
					label: "Remove",
					danger: true,
					confirm: `Remove the marketplace ${name}?`,
					run: slash(`/marketplace remove ${name}`),
				},
			],
		};
	});
}

/** `[id] type (status) — 12s agent`, the job's lines below it (`/jobs full` in one code fence, behind tree rails). */
export function jobRows(text: string): PanelRow[] | null {
	const rows: PanelRow[] = [];
	for (const line of lines(text)) {
		if (/^`{3,}/.test(line)) continue;
		const m = /\[([^\]\s]+)\] (\S+) \(([^)]+)\) — (.*)$/.exec(line);
		if (m) {
			const [, id, type, status, rest] = m as unknown as [string, string, string, string, string];
			const running = status === "running";
			rows.push({
				key: id,
				title: id,
				detail: `${type} · ${rest}`,
				badge: status,
				on: running,
				actions: running ? [{ label: "Stop", danger: true, run: slash(`/jobs kill ${id}`) }] : [],
			});
		} else if (rows.length > 0) rows.at(-1)!.detail += `\n${line.replace(/^[\s│├└─]+/, "")}`;
	}
	return rows.length > 0 ? rows : null;
}

/** `* name` (active), `- name` (available), `~ name` (mounted as a shell command). */
export function toolRows(text: string): PanelRow[] | null {
	const badge = { "*": "active", "-": "inactive", "~": "shell" } as const;
	return rowsOf(text, line => {
		const m = /^([*~-]) (\S+)$/.exec(line.trim());
		if (!m) return null;
		const mark = m[1] as keyof typeof badge;
		const name = m[2]!;
		return {
			key: `${mark}${name}`,
			title: name,
			badge: badge[mark],
			on: mark !== "-",
			actions:
				mark === "*"
					? [
							{
								label: "Force next turn",
								fields: [
									{
										name: "prompt",
										label: "Prompt",
										kind: "textarea",
										placeholder: "Empty: applies to your next message",
									},
								],
								run: v => words(`/force ${name}`, v.prompt),
								after: "close",
							},
						]
					: [],
		};
	});
}

const TODO_STATUS: Record<string, { badge: string; on?: boolean }> = {
	" ": { badge: "pending" },
	x: { badge: "completed", on: true },
	"/": { badge: "in progress", on: true },
	">": { badge: "in progress", on: true },
	"-": { badge: "dropped", on: false },
	"~": { badge: "dropped", on: false },
};

/** omp's todo Markdown: `# Phase` and `- [x] task`. */
export function todoRows(text: string): PanelRow[] | null {
	let phase = "";
	const rows: PanelRow[] = [];
	for (const line of lines(text)) {
		if (line.startsWith("# ")) phase = line.slice(2).trim();
		const m = /^- \[(.?)\] (.+)$/.exec(line);
		if (!m) continue;
		const task = m[2]!;
		const status = TODO_STATUS[m[1]!.toLowerCase() || " "] ?? TODO_STATUS[" "]!;
		const open = status.badge === "pending" || status.badge === "in progress";
		rows.push({
			key: `${rows.length}`,
			title: task,
			detail: phase,
			...status,
			actions: [
				...(status.badge === "pending" ? [{ label: "Start", run: slash(`/todo start ${task}`) }] : []),
				...(open
					? [
							{ label: "Done", run: slash(`/todo done ${task}`) },
							{ label: "Drop", run: slash(`/todo drop ${task}`) },
						]
					: []),
				{ label: "Remove", danger: true, run: slash(`/todo rm ${task}`) },
			],
		});
	}
	return rows.length > 0 ? rows : null;
}

/** `- label [Provider · provider/id]: 2 saved, 1 usable now (active)` */
export function resetRows(text: string): PanelRow[] | null {
	return rowsOf(text, line => {
		const m = /^- (.+) \[(.+) · ([^\]\s]+)\]: (.*)$/.exec(line);
		if (!m) return null;
		const [, label, provider, target, detail] = m as unknown as [string, string, string, string, string];
		const usable = Number(/(\d+) usable now/.exec(detail)?.[1] ?? 0);
		return {
			key: target,
			title: label,
			detail: `${provider} · ${detail}`,
			actions:
				usable > 0
					? [
							{
								label: "Spend a reset",
								danger: true,
								confirm: `Spend one saved rate-limit reset of ${label}? It cannot be undone.`,
								run: slash(`/usage reset ${target}`),
							},
						]
					: [],
		};
	});
}

/** `1. label (active)` */
export function accountRows(text: string): PanelRow[] | null {
	return rowsOf(text, line => {
		const m = /^(\d+)\. (.+?)( \(active\))?$/.exec(line);
		if (!m) return null;
		const active = m[3] !== undefined;
		return {
			key: m[1]!,
			title: m[2]!,
			...(active ? { badge: "active", on: true } : {}),
			actions: active ? [] : [{ label: "Pin", run: slash(`/session pin ${m[1]}`) }],
		};
	});
}

/** The workspace directories: one per indented line, the working directory marked. */
export function directoryRows(text: string): PanelRow[] | null {
	return rowsOf(text, line => {
		if (!line.startsWith("  ")) return null;
		const path = line.trim();
		const cwd = path.endsWith(" (working directory)");
		return cwd
			? { key: path, title: path.replace(/ \(working directory\)$/, ""), badge: "working directory" }
			: {
					key: path,
					title: path,
					actions: [
						// Quoted: omp takes a pasted shell path, where a bare backslash escapes.
						{ label: "Remove", danger: true, run: slash(`/remove-dir "${path}"`) },
					],
				};
	});
}

/** `temperature: 0.2, top_p: provider default, …` */
export function samplingRows(text: string): PanelRow[] | null {
	const rows = [...text.matchAll(/(temperature|top_p|top_k): ([^,\n]+)/g)].map(([, name, value]): PanelRow => {
		const own = value !== "provider default";
		return {
			key: name!,
			title: name!,
			badge: value,
			on: own,
			actions: [
				{
					label: "Set",
					fields: [{ name: "value", label: name!, kind: "number", required: true }],
					run: v => `/sampling ${name} ${v.value}`,
				},
				...(own ? [{ label: "Reset", run: slash(`/sampling ${name} default`) }] : []),
			],
		};
	});
	return rows.length > 0 ? rows : null;
}

/** `Thinking: high` / `Available: off, low, …` */
export function effortRows(text: string): PanelRow[] | null {
	const current = /^Thinking: (.+)$/m.exec(text)?.[1];
	const available = /^Available: (.+)$/m.exec(text)?.[1]?.split(", ");
	return (
		available?.map(level => ({
			key: level,
			title: level,
			...(level === current
				? { badge: "current", on: true }
				: { actions: [{ label: "Use", run: slash(`/effort ${level}`) }] }),
		})) ?? null
	);
}

const onOff = (command: string): PanelAction[] => [
	{ label: "On", run: slash(`/${command} on`) },
	{ label: "Off", run: slash(`/${command} off`) },
];

/** The session's switches, from `/session info`, `/skillful status` and `/extended-context status`. */
export function switchRows([info = "", skills = "", context = ""]: readonly string[]): PanelRow[] {
	const value = (label: string): string | undefined => new RegExp(`^${label}: (.+)$`, "m").exec(info)?.[1];
	const row = (
		command: string,
		title: string,
		detail: string,
		badge: string | undefined,
		on: boolean | undefined,
	): PanelRow => ({ key: command, title, detail, badge, on, actions: onOff(command) });
	const tier = value("Fast tier");
	const slow = value("Slow mode");
	const computer = value("Computer use");
	const skillful = /Skill listing: (on|off)/.exec(skills)?.[1];
	const extended = /Extended context is (on|off)/.exec(context)?.[1];
	const fast = tier === undefined ? undefined : tier.startsWith("Fast");
	const ultra = tier === undefined ? undefined : tier === "Ultrafast";
	const shown = (on: boolean | undefined): string | undefined => (on === undefined ? undefined : on ? "on" : "off");
	return [
		row("fast", "Fast", "Priority service tier", shown(fast), fast),
		row("ultrafast", "Ultrafast", "Fastest tier, on supported OpenAI-family models", shown(ultra), ultra),
		row(
			"slow",
			"Slow",
			"Flex tier (OpenAI, Google), or low priority past the Claude session limit",
			slow,
			slow === undefined ? undefined : slow !== "off",
		),
		row(
			"computer",
			"Computer use",
			"For this session",
			computer,
			computer === undefined ? undefined : computer === "enabled",
		),
		row("skillful", "Skill listing", "Lists the skills in the prompt, for this session", skillful, skillful === "on"),
		row(
			"extended-context",
			"Extended context",
			"Larger context windows (saved to settings)",
			extended,
			extended === "on",
		),
		{
			key: "browser",
			title: "Browser",
			detail: "Whether the agent's browser shows a window (saved to settings)",
			actions: [
				{ label: "Headless", run: slash("/browser headless") },
				{ label: "Visible", run: slash("/browser visible") },
			],
		},
	];
}

const SWITCHES: PanelSpec = {
	title: "Session switches",
	sections: [
		{
			id: "switches",
			label: "Switches",
			load: ["/session info", "/skillful status", "/extended-context status"],
			rows: switchRows,
		},
	],
};

const EXTENSIONS: readonly PanelSection[] = [
	{
		id: "mcp",
		label: "MCP servers",
		load: ["/mcp list"],
		rows: ([out]) => mcpRows(out!),
		actions: [
			{
				label: "Add server",
				primary: true,
				fields: [
					{ name: "name", label: "Name", required: true },
					{
						name: "target",
						label: "URL or command",
						required: true,
						placeholder: "https://example.com/mcp or npx -y some-server",
					},
					SCOPE,
				],
				run: v =>
					/^https?:\/\//i.test(v.target!)
						? `/mcp add ${v.name} --scope ${v.scope} --url ${v.target}`
						: `/mcp add ${v.name} --scope ${v.scope} -- ${v.target}`,
			},
			{ label: "Reload", run: slash("/mcp reload") },
			{ label: "Resources", run: slash("/mcp resources"), after: "show" },
			{ label: "Prompts", run: slash("/mcp prompts"), after: "show" },
		],
	},
	{
		id: "plugins",
		label: "Plugins",
		load: ["/plugins list"],
		rows: ([out]) => pluginRows(out!),
		actions: [{ label: "Reload plugins", run: slash("/reload-plugins") }],
	},
	{
		id: "marketplace",
		label: "Marketplaces",
		load: ["/marketplace list"],
		rows: ([out]) => marketplaceRows(out!),
		actions: [
			{
				label: "Add marketplace",
				primary: true,
				fields: [
					{ name: "source", label: "Source", required: true, placeholder: "owner/repo, a Git URL or a path" },
				],
				run: v => `/marketplace add ${v.source}`,
			},
			{ label: "Update all", run: slash("/marketplace update") },
		],
	},
	{
		id: "installed",
		label: "Installed",
		load: ["/marketplace installed"],
		rows: ([out]) => installedRows(out!),
		actions: [{ label: "Upgrade all", run: slash("/marketplace upgrade") }],
	},
	{
		id: "ssh",
		label: "SSH hosts",
		load: ["/ssh list"],
		rows: ([out]) => sshRows(out!),
		actions: [
			{
				label: "Add host",
				primary: true,
				fields: [
					{ name: "name", label: "Name", required: true },
					{ name: "host", label: "Host", required: true },
					{ name: "user", label: "User" },
					{ name: "port", label: "Port", kind: "number", placeholder: "22" },
					{ name: "key", label: "Key file", placeholder: "~/.ssh/id_ed25519" },
					SCOPE,
				],
				run: v =>
					words(
						`/ssh add ${v.name} --host ${v.host}`,
						v.user && `--user ${v.user}`,
						v.port && `--port ${v.port}`,
						v.key && `--key ${v.key}`,
						`--scope ${v.scope}`,
					),
			},
		],
	},
];
const extensions = (initial: string): PanelSpec => ({ title: "Extensions", sections: EXTENSIONS, initial });

const TOOLS: PanelSpec = {
	title: "Tools",
	sections: [{ id: "tools", label: "Tools", load: ["/tools"], rows: ([out]) => toolRows(out!) }],
};

const WORKSPACE: readonly PanelSection[] = [
	{
		id: "dirs",
		label: "Directories",
		load: ["/dirs"],
		rows: ([out]) => directoryRows(out!),
		actions: [
			{
				label: "Add directory",
				primary: true,
				fields: [{ name: "path", label: "Path", required: true }],
				run: v => `/add-dir "${v.path}"`,
			},
		],
	},
	{
		id: "wt",
		label: "New worktree",
		intro: "Moves this session into a new Git worktree, uncommitted changes included. A running turn is stopped.",
		actions: [
			{
				label: "Create and move",
				primary: true,
				fields: [{ name: "branch", label: "Branch", placeholder: "Empty: omp names it" }],
				run: v => words("/wt", v.branch),
				after: "close",
			},
		],
	},
];

const only = (title: string, section: Omit<PanelSection, "id" | "label">): PanelSpec => ({
	title,
	sections: [{ id: "main", label: title, ...section }],
});

const DASHBOARD = only("Stats", {
	intro: "Starts omp's stats dashboard on the session's machine. Its address opens in a browser on that machine.",
	actions: [
		{ label: "Start dashboard", primary: true, run: slash("/stats"), after: "show" },
		{ label: "This session's trace", run: slash("/trace"), after: "show" },
	],
});

const SPECS: Record<string, PanelSpec> = {
	fast: SWITCHES,
	ultrafast: SWITCHES,
	slow: SWITCHES,
	computer: SWITCHES,
	browser: SWITCHES,
	skillful: SWITCHES,
	"extended-context": SWITCHES,
	mcp: extensions("mcp"),
	plugins: extensions("plugins"),
	marketplace: extensions("marketplace"),
	ssh: extensions("ssh"),
	extensions: extensions("mcp"),
	tools: TOOLS,
	force: TOOLS,
	dirs: { title: "Workspace", sections: WORKSPACE },
	"add-dir": { title: "Workspace", sections: WORKSPACE },
	"remove-dir": { title: "Workspace", sections: WORKSPACE },
	wt: { title: "Workspace", sections: WORKSPACE, initial: "wt" },
	stats: DASHBOARD,
	trace: DASHBOARD,
	effort: only("Thinking level", { load: ["/effort"], rows: ([out]) => effortRows(out!) }),
	// The status line's context panel, while it has no figure to hang it from.
	context: only("Context", { load: ["/context"] }),
	sampling: only("Sampling", {
		intro: "Overrides for this session; providers support them to different degrees.",
		load: ["/sampling"],
		rows: ([out]) => samplingRows(out!),
	}),
	advisor: only("Advisor", {
		intro: "A second model that reviews each turn and injects notes. Its model is the `advisor` role (/model).",
		load: ["/advisor status"],
		actions: [
			{ label: "Turn on", run: slash("/advisor on") },
			{ label: "Turn off", run: slash("/advisor off") },
			{ label: "Transcript", run: slash("/advisor dump"), after: "show" },
		],
	}),
	prewalk: only("Prewalk", {
		intro: "Hands the session to another model at the next edit, once the plan stands.",
		actions: [
			{
				label: "Arm",
				primary: true,
				fields: [{ name: "into", label: "Hand off to", placeholder: "Model or @role; empty: the configured one" }],
				run: v => words("/prewalk", v.into),
			},
			{
				label: "Restart",
				fields: [
					{ name: "from", label: "Plan with", placeholder: "Model or @role; empty: the configured one" },
					{ name: "into", label: "Hand off to", placeholder: "Needs “Plan with”" },
				],
				run: v => words("/prewalk restart", v.from, v.from && v.into),
			},
			{ label: "Turn off", run: slash("/prewalk off") },
		],
	}),
	jobs: only("Background jobs", {
		load: ["/jobs full"],
		rows: ([out]) => jobRows(out!),
		markdown: true,
		actions: [
			{
				label: "Stop all",
				danger: true,
				confirm: "Stop every running background job?",
				run: slash("/jobs kill all"),
			},
		],
	}),
	todo: only("Todos", {
		load: ["/todo"],
		rows: ([out]) => todoRows(out!),
		actions: [
			{
				label: "Add task",
				primary: true,
				fields: [
					{ name: "task", label: "Task", required: true },
					{ name: "phase", label: "Phase", placeholder: "Empty: the last one" },
				],
				run: v => words("/todo append", v.phase && quoted(v.phase), quoted(v.task!)),
			},
			{ label: "All done", confirm: "Mark every task completed?", run: slash("/todo done") },
			{ label: "Clear", danger: true, confirm: "Remove every task?", run: slash("/todo rm") },
			{
				label: "Export",
				fields: [{ name: "path", label: "File", placeholder: "TODO.md" }],
				run: v => words("/todo export", v.path),
				after: "show",
			},
			{
				label: "Import",
				fields: [{ name: "path", label: "File (replaces the list)", placeholder: "TODO.md" }],
				run: v => words("/todo import", v.path),
			},
		],
	}),
	session: {
		title: "Session",
		sections: [
			{
				id: "info",
				label: "Info",
				load: ["/session info"],
				actions: [
					{
						label: "Rename",
						fields: [{ name: "title", label: "Title", required: true }],
						run: v => `/rename ${v.title}`,
					},
				],
			},
			{
				id: "accounts",
				label: "Account",
				intro: "The provider account this session uses. Unpinned, omp picks one itself.",
				load: ["/session pin"],
				rows: ([out]) => accountRows(out!),
				actions: [{ label: "Unpin", run: slash("/session unpin") }],
			},
		],
	},
	usage: {
		title: "Usage",
		sections: [
			{ id: "usage", label: "Limits", load: ["/usage"] },
			{ id: "resets", label: "Saved resets", load: ["/usage reset"], rows: ([out]) => resetRows(out!) },
		],
	},
	perf: only("CPU sampling", {
		load: ["/perf"],
		markdown: true,
		actions: [
			{
				label: "Other period",
				fields: [{ name: "days", label: "Days", kind: "number", required: true }],
				run: v => `/perf ${v.days}`,
				after: "show",
			},
		],
	}),
	changelog: only("omp changelog", {
		load: ["/changelog last 3"],
		markdown: true,
		actions: [{ label: "Full changelog", run: slash("/changelog full"), after: "show" }],
	}),
	memory: {
		title: "Memory",
		sections: [
			{
				id: "view",
				label: "Injected",
				load: ["/memory view"],
				markdown: true,
				actions: [
					{ label: "Consolidate now", run: slash("/memory sync") },
					{ label: "Queue a rebuild", run: slash("/memory rebuild") },
					{
						label: "Clear memory",
						danger: true,
						confirm: "Delete all persisted memory and its artifacts?",
						run: slash("/memory clear"),
					},
				],
			},
			{ id: "queue", label: "Queue", load: ["/memory queue"], markdown: true },
			{ id: "stats", label: "Statistics", load: ["/memory stats"], markdown: true },
			{ id: "diagnose", label: "Diagnosis", load: ["/memory diagnose"], markdown: true },
		],
	},
	shake: only("Shake", {
		intro: "Drops heavy content from the model's context. The transcript stays.",
		actions: [
			{ label: "Tool results and large blocks", primary: true, run: slash("/shake elide"), after: "close" },
			{ label: "Images", run: slash("/shake images"), after: "close" },
			{ label: "Thinking", run: slash("/shake thinking"), after: "close" },
		],
	}),
	handoff: only("Handoff", {
		actions: [
			{
				label: "Compact with a handoff summary",
				primary: true,
				fields: [{ name: "focus", label: "Focus", kind: "textarea", placeholder: "What the summary must keep" }],
				run: v => words("/handoff", v.focus),
				after: "close",
			},
			{ label: "Export a brief without a model", run: slash("/handoff --local"), after: "show" },
		],
	}),
	rename: only("Rename session", {
		actions: [
			{
				label: "Rename",
				primary: true,
				fields: [{ name: "title", label: "Title", required: true }],
				run: v => `/rename ${v.title}`,
				after: "close",
			},
			{ label: "Generate a title", run: slash("/rename"), after: "close" },
		],
	}),
	export: only("Export to HTML", {
		intro: "Writes the file on the session's machine.",
		actions: [
			{
				label: "Export",
				primary: true,
				fields: [
					{ name: "path", label: "File", placeholder: "Empty: omp names it" },
					{ name: "themes", label: "Use my omp themes", kind: "checkbox" },
				],
				run: v => words("/export", v.themes && "--themes", v.path),
				after: "show",
			},
		],
	}),
	dump: only("Dump", {
		intro: "Files are written to the temporary directory of the session's machine and may contain secrets.",
		actions: [
			{ label: "Transcript as text", primary: true, run: slash("/dump"), after: "show" },
			{ label: "Zip with sub-agents", run: slash("/dump all"), after: "show" },
			{ label: "Anonymized zip", run: slash("/dump anon"), after: "show" },
		],
	}),
	share: only("Share session", {
		intro: "Uploads the whole transcript, encrypted, to omp's share server (or a secret gist). Anyone with the link can read it.",
		actions: [{ label: "Upload and create link", run: slash("/share"), after: "show" }],
	}),
	commit: only("Commit", {
		intro: "The agent commits only what it and its sub-agents changed.",
		actions: [
			{
				label: "Commit",
				primary: true,
				fields: [{ name: "instructions", label: "Instructions", kind: "textarea", placeholder: "Optional" }],
				run: v => words("/commit", v.instructions),
				after: "close",
			},
		],
	}),
	ratchet: only("Ratchet", {
		intro: "Builds (or reuses) an eval for an LLM flow, then improves it unattended.",
		actions: [
			{
				label: "Start",
				primary: true,
				fields: [{ name: "goal", label: "Flow and goal", kind: "textarea" }],
				run: v => words("/ratchet", v.goal),
				after: "close",
			},
		],
	}),
	clear: only("Clear context", {
		intro: "The model starts from an empty context. The session and its transcript stay.",
		actions: [
			{
				label: "Clear context",
				danger: true,
				run: (_, sessionId) => ({ t: "session.clear", sessionId }),
				after: "close",
			},
		],
	}),
	delete: only("Delete session", {
		intro: "Stops the session and permanently deletes its transcript from the machine.",
		actions: [
			{
				label: "Delete session",
				danger: true,
				run: (_, sessionId) => ({ t: "session.delete", sessionId }),
				after: "close",
			},
		],
	}),
	loop: only("Loop", {
		intro: "Repeats a prompt after every run. Run /loop again to turn it off.",
		actions: [
			{
				label: "Start loop",
				primary: true,
				fields: [
					{ name: "prompt", label: "Prompt", kind: "textarea", placeholder: "Empty: the next message you send" },
					{ name: "bound", label: "Limit", placeholder: "10 (runs) or 30m; empty: none" },
					{
						name: "gate",
						label: "Condition",
						kind: "select",
						options: [
							{ value: "", label: "None" },
							{ value: "until", label: "Until the command succeeds" },
							{ value: "while", label: "While the command succeeds" },
						],
					},
					{ name: "check", label: "Command", placeholder: "bun test" },
				],
				run: (v, sessionId) => ({
					t: "session.loop",
					sessionId,
					args: words(v.bound, v.gate && v.check && `--${v.gate} ${quoted(v.check)}`, v.prompt),
				}),
				after: "close",
			},
		],
	}),
	hotkeys: only("Keyboard shortcuts", {
		load: [],
		rows: () =>
			[
				["Enter", "Send; while a turn runs, steer it or queue the message"],
				["Shift+Enter", "New line"],
				["↑ / ↓", "Earlier prompts, at the first or last line of the draft"],
				["/", "Commands: Enter opens a command's window, Tab completes it to type arguments"],
				["!command", "Run a shell command; the model sees its output"],
				["!!command", "Run a shell command without telling the model"],
				["Esc", "Close a menu or window"],
			].map(([key, what]) => ({ key: key!, title: key!, detail: what })),
	}),
};

/** An argument of omp's shell-like command line, in the quotes its text does not contain. */
export function quoted(text: string): string {
	return text.includes('"') && !text.includes("'") ? `'${text}'` : `"${text.replaceAll('"', "'")}"`;
}

function compactPanel(command: SlashCommandWire): PanelSpec {
	const modes = command.subcommands ?? [];
	return only("Compact context", {
		actions: [
			{
				label: "Compact",
				primary: true,
				fields: [
					{
						name: "mode",
						label: "Mode",
						kind: "select",
						options: [
							{ value: "", label: "Default" },
							...modes.map(m => ({ value: m.name, label: `${m.name}: ${m.description ?? ""}` })),
						],
					},
					{ name: "focus", label: "Focus", kind: "textarea", placeholder: "What the summary must keep" },
				],
				run: v => {
					// Modes that write no summary of their own refuse a focus.
					const takesFocus = v.mode === "" || modes.some(m => m.name === v.mode && m.usage !== undefined);
					return words("/compact", v.mode, takesFocus ? v.focus : undefined);
				},
				after: "close",
			},
		],
	});
}

function goalPanel(goal: GoalWire | undefined): PanelSpec {
	const op = (name: "pause" | "resume" | "drop"): PanelAction["run"] => {
		return (_, sessionId) => ({ t: "session.goal", sessionId, op: name });
	};
	return only("Goal", {
		intro: goal ? `${goal.status}: ${goal.objective}` : "The agent keeps working on a goal across runs.",
		actions: [
			{
				label: goal ? "Replace goal" : "Set goal",
				primary: true,
				fields: [
					{ name: "objective", label: "Objective", kind: "textarea", required: true },
					{ name: "budget", label: "Token budget", kind: "number", placeholder: "None" },
				],
				run: (v, sessionId) => ({
					t: "session.goal",
					sessionId,
					op: "create",
					objective: v.objective!,
					...(v.budget ? { tokenBudget: Number(v.budget) } : {}),
				}),
				after: "close",
			},
			...(goal
				? [
						goal.status === "active"
							? { label: "Pause", run: op("pause"), after: "close" as const }
							: { label: "Resume", run: op("resume"), after: "close" as const },
						{ label: "Drop", danger: true, run: op("drop"), after: "close" as const },
					]
				: []),
		],
	});
}

/** A command without a window of its own: a button per subcommand, with room for its arguments. */
function subcommandPanel(command: SlashCommandWire): PanelSpec {
	return only(`/${command.name}`, {
		intro: command.description,
		rows: () =>
			command.subcommands!.map(sub => ({
				key: sub.name,
				title: sub.name,
				detail: sub.description,
				actions: [
					{
						label: "Run",
						fields: [{ name: "args", label: "Arguments", placeholder: sub.usage ?? "Optional" }],
						run: v => words(`/${command.name} ${sub.name}`, v.args),
						after: "show",
					},
				],
			})),
		load: [],
	});
}

/** Commands with subcommands that already have another place: the model hub and the composer's own model list. */
const NO_PANEL: Record<string, true> = { model: true, switch: true, modelpreset: true };

/** The window of `command`, or null when it has none (it then just runs). `goal`: the session's, for `/goal`. */
export function commandPanel(command: SlashCommandWire, goal?: GoalWire): PanelSpec | null {
	// An extension's or a file's command of the same name is not omp's.
	if (command.source !== "builtin" || NO_PANEL[command.name]) return null;
	if (command.name === "goal") return goalPanel(goal);
	if (command.name === "compact") return compactPanel(command);
	return SPECS[command.name] ?? (command.subcommands?.length ? subcommandPanel(command) : null);
}
