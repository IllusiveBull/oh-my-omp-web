import "./dom-shim";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Ack, SessionTreeNode } from "@omp-web/protocol";
import { CommandPanel } from "../src/components/command-panel";
import {
	accountRows,
	commandPanel,
	directoryRows,
	discoverRows,
	effortRows,
	installedRows,
	jobRows,
	marketplaceRows,
	mcpRows,
	type PanelRow,
	pluginRows,
	resetRows,
	samplingRows,
	sshRows,
	switchRows,
	todoRows,
	toolRows,
} from "../src/lib/command-panels";
import { treeRows } from "../src/lib/session-tree";
import { presentEntries } from "../src/lib/custom-messages";
import { parseShellCommand, shellDraftOf } from "../src/lib/shell-command";
import { type ClientRequest, DaemonClient } from "../src/store/daemon-client";
import { type FakeDom, installFakeDom } from "./fake-dom";

/** What each button of a row runs, by label. */
const runs = (row: PanelRow | undefined, values: Record<string, string> = {}): Record<string, unknown> =>
	Object.fromEntries((row?.actions ?? []).map(a => [a.label, a.run(values, "s")]));

describe("omp's command output as rows", () => {
	test("/mcp list: only what applies to a server's state and scope", () => {
		const rows = mcpRows(
			"demo | stdio | enabled | npx [project]\nweb | http | disabled | https://e.com/mcp [user]\nx | http | enabled | https://x/ [claude]",
		)!;
		expect(rows.map(r => [r.title, r.on])).toEqual([
			["demo", true],
			["web", false],
			["x", true],
		]);
		expect(runs(rows[0])).toEqual({
			Test: "/mcp test demo",
			Disable: "/mcp disable demo",
			Remove: "/mcp remove demo --scope project",
		});
		expect(runs(rows[1])).toEqual({ Enable: "/mcp enable web", Remove: "/mcp remove web --scope user" });
		expect(Object.keys(runs(rows[2]))).toEqual(["Test", "Sign in again", "Disable"]);
		expect(mcpRows("No MCP servers configured.")).toBeNull();
	});

	test("/ssh list, /plugins list, /marketplace", () => {
		expect(sshRows("box | h.example | - | 22 [user]")![0]).toMatchObject({
			title: "box",
			detail: "h.example:22 · user",
		});
		const plugins = pluginRows(
			"npm plugins:\n  @a/tool@1.2.0 (disabled)\n\nmarketplace plugins:\n  fmt@core v2.0 [project] [shadowed]",
		)!;
		expect(plugins.map(p => runs(p))).toEqual([
			{ Enable: "/plugins enable @a/tool" },
			{ Disable: "/plugins disable --scope project fmt@core" },
		]);
		expect(installedRows("Installed plugins:\n  fmt@core [user] (1 entry)")!.map(p => runs(p))).toEqual([
			{
				Upgrade: "/marketplace upgrade --scope user fmt@core",
				Uninstall: "/marketplace uninstall --scope user fmt@core",
			},
		]);
		const [market] = marketplaceRows(
			"Marketplaces:\n  core  https://github.com/a/b\n\nUse /marketplace discover to browse",
		)!;
		expect(market!.open!.section.load).toEqual(["/marketplace discover core"]);
		expect(marketplaceRows("No marketplaces configured.\n\nGet started:\n  /marketplace add a/b")).toBeNull();
		const found = discoverRows("Available plugins:\n  - fmt@2.0\n      Formats code\n  - bare", "core")!;
		expect(found.map(r => [r.title, r.badge, r.detail])).toEqual([
			["fmt", "2.0", "Formats code"],
			["bare", undefined, undefined],
		]);
		expect(runs(found[0], { scope: "user" })).toEqual({ Install: "/marketplace install --scope user fmt@core" });
	});

	test("/jobs full: job lines under their job; only a running one can be stopped", () => {
		const rows = jobRows(
			"Background Jobs\nRunning: 1\n\n```text\n[a1] bash (running) — 12s\n  Watch the build\n└─ [b2] task (completed) — 3m Scout\n```",
		)!;
		expect(rows.map(r => [r.key, r.badge, r.detail])).toEqual([
			["a1", "running", "bash · 12s\nWatch the build"],
			["b2", "completed", "task · 3m Scout"],
		]);
		expect(runs(rows[0])).toEqual({ Stop: "/jobs kill a1" });
		expect(runs(rows[1])).toEqual({});
	});

	test("/todo, /tools, /usage reset, /session pin, /dirs, /sampling, /effort", () => {
		const todos = todoRows("# Phase A\n- [ ] Write the docs\n- [/] Ship\n\n# B\n- [x] Plan")!;
		expect(todos.map(t => [t.detail, t.badge, Object.keys(runs(t))])).toEqual([
			["Phase A", "pending", ["Start", "Done", "Drop", "Remove"]],
			["Phase A", "in progress", ["Done", "Drop", "Remove"]],
			["B", "completed", ["Remove"]],
		]);
		const tools = toolRows("* read\n- lsp\n~ lsp")!;
		expect(tools.map(t => [t.title, t.badge])).toEqual([
			["read", "active"],
			["lsp", "inactive"],
			["lsp", "shell"],
		]);
		expect(new Set(tools.map(t => t.key)).size).toBe(3);
		const resets = resetRows(
			"Saved rate-limit resets:\n- me@x.io [Anthropic · anthropic/7]: 2 saved, 1 usable now (active)\n- b [OpenAI · openai/9]: 1 saved, 0 usable now",
		)!;
		expect(resets.map(r => runs(r))).toEqual([{ "Spend a reset": "/usage reset anthropic/7" }, {}]);
		expect(accountRows("OAuth accounts for X:\n1. a@x (active)\n2. b@x")!.map(r => runs(r))).toEqual([
			{},
			{ Pin: "/session pin 2" },
		]);
		expect(
			directoryRows("Workspace directories:\n  /w (working directory)\n  /other dir")!.map(r => runs(r)),
		).toEqual([{}, { Remove: '/remove-dir "/other dir"' }]);
		expect(samplingRows("temperature: 0.2, top_p: provider default")!.map(r => Object.keys(runs(r)))).toEqual([
			["Set", "Reset"],
			["Set"],
		]);
		expect(effortRows("Thinking: high\nAvailable: off, high")!.map(r => runs(r))).toEqual([
			{ Use: "/effort off" },
			{},
		]);
		expect(effortRows("x/y does not support thinking")).toBeNull();
	});

	test("session switches read their state from three reports", () => {
		const rows = switchRows([
			"Fast tier: Ultrafast\nSlow mode: flex tier\nComputer use: disabled",
			"Skill listing: on (session override).",
			"Extended context is off.",
		]);
		expect(Object.fromEntries(rows.map(r => [r.key, r.on]))).toEqual({
			fast: false,
			ultrafast: true,
			slow: true,
			computer: false,
			skillful: true,
			"extended-context": false,
			browser: undefined,
		});
	});
});

test("only omp's own commands have a window; an unknown one with subcommands gets a generic one", () => {
	expect(commandPanel({ name: "mcp", source: "extension" })).toBeNull();
	expect(commandPanel({ name: "retry", source: "builtin" })).toBeNull();
	expect(commandPanel({ name: "model", source: "builtin", subcommands: [{ name: "x" }] })).toBeNull();
	const [row] = commandPanel({ name: "later", source: "builtin", subcommands: [{ name: "go", usage: "<x>" }] })!
		.sections[0]!.rows!([])!;
	expect(runs(row, { args: "now" })).toEqual({ Run: "/later go now" });
});

test("a compaction mode that refuses a focus is sent without it", () => {
	const spec = commandPanel({
		name: "compact",
		source: "builtin",
		subcommands: [{ name: "soft", usage: "[focus]" }, { name: "shake" }],
	})!;
	const [compact] = spec.sections[0]!.actions!;
	expect(compact!.run({ mode: "", focus: "api" }, "s")).toBe("/compact api");
	expect(compact!.run({ mode: "soft", focus: "api" }, "s")).toBe("/compact soft api");
	expect(compact!.run({ mode: "shake", focus: "api" }, "s")).toBe("/compact shake");
});

describe("treeRows", () => {
	const node = (id: string, parentId: string | null, active: boolean, kind: "user" | "assistant" = "user") =>
		({ id, parentId, active, kind, text: `text ${id}`, timestamp: "" }) satisfies SessionTreeNode;
	// a → b → c, and after rewinding a → d → e (current)
	const nodes = [
		node("a", null, true),
		node("b", "a", false, "assistant"),
		node("c", "b", false),
		node("d", "a", true, "assistant"),
		node("e", "d", true),
	];
	test("side branches are indented and come first; the current one ends the list", () => {
		expect(treeRows(nodes, false, "").map(r => [r.node.id, r.depth])).toEqual([
			["a", 0],
			["b", 1],
			["c", 1],
			["d", 0],
			["e", 0],
		]);
	});
	test("filters by sender and text", () => {
		expect(treeRows(nodes, true, "").map(r => r.node.id)).toEqual(["a", "c", "e"]);
		expect(treeRows(nodes, false, "TEXT D").map(r => r.node.id)).toEqual(["d"]);
	});
});

describe("shell commands", () => {
	test("! runs a command, !! keeps it from the model", () => {
		expect(parseShellCommand(" !ls -la\n")).toEqual({ command: "ls -la", exclude: false });
		expect(parseShellCommand("!! env")).toEqual({ command: "env", exclude: true });
		expect(parseShellCommand("!")).toEqual({ command: "", exclude: false });
		expect(parseShellCommand("say !")).toBeNull();
	});

	test("omp's record shows as a bash card that names who ran it, and recalls as typed", () => {
		const entry = {
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: {
				role: "bashExecution",
				command: "false",
				output: "boom\n",
				exitCode: 1,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 1,
			},
		} as never;
		expect(shellDraftOf(entry)).toBe("!!false");
		const [call, result] = presentEntries([entry]) as readonly { message: unknown }[];
		expect(call!.message).toMatchObject({
			content: [
				{
					type: "toolCall",
					id: "e1/run",
					name: "bash",
					intent: "You ran this (hidden from the model)",
					arguments: { command: "false" },
				},
			],
		});
		expect(result!.message).toMatchObject({
			toolCallId: "e1/run",
			isError: true,
			content: [{ type: "text", text: "boom\n[exit code 1]" }],
		});
	});
});

describe("CommandPanel", () => {
	let dom: FakeDom;
	beforeAll(async () => {
		dom = await installFakeDom();
	});
	afterAll(() => dom.uninstall());

	class McpClient extends DaemonClient {
		commands: string[] = [];
		enabled = true;
		override request(_machine: string, request: ClientRequest): Promise<Ack> {
			if (request.t !== "session.command") throw new Error(`unexpected ${request.t}`);
			this.commands.push(request.command);
			if (request.command === "/mcp disable demo") this.enabled = false;
			const output =
				request.command === "/mcp list"
					? `demo | stdio | ${this.enabled ? "enabled" : "disabled"} | npx [project]`
					: 'Server "demo" changed.';
			return Promise.resolve({ t: "ack", reqId: "", ok: true, data: { output } });
		}
	}

	test("a row's button runs its command and rereads the list; a destructive one asks first", async () => {
		const client = new McpClient("ws://x/ws");
		const spec = commandPanel({ name: "mcp", source: "builtin" })!;
		const view = await dom.mount(
			<CommandPanel client={client} machine="m" sessionId="s" spec={spec} onRun={() => {}} onClose={() => {}} />,
		);
		await view.until(() => view.query('[data-row="project/demo"]') !== null);
		const button = (label: string) =>
			view.queryAll("[data-row] button").find(b => b.textContent === label) as unknown as { click(): void };
		await view.act(() => button("Remove").click());
		expect(client.commands).toEqual(["/mcp list"]);
		expect(view.query(".cmd-form")?.textContent).toContain("Remove demo from the project config?");
		await view.act(() => button("Disable").click());
		await view.until(() => client.commands.length === 3);
		await view.until(() => view.query(".cmd-badge")?.textContent === "disabled");
		expect(client.commands).toEqual(["/mcp list", "/mcp disable demo", "/mcp list"]);
		expect(view.query(".cmd-result")?.textContent).toContain('Server "demo" changed.');
		await view.unmount();
	});
});
