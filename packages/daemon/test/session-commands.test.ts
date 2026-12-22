import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ompSettings } from "../src/omp-settings";
import { HostedSession } from "../src/session";
import { sessionTree } from "../src/session-tree";
import { FakeSource } from "./fake-source";

const message = (id: string, parentId: string | null, role: "user" | "assistant", content: unknown): SessionEntry =>
	({
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role,
			content,
			timestamp: 1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
		},
	}) as unknown as SessionEntry;
const text = (value: string) => [{ type: "text", text: value }];
const call = [{ type: "toolCall", id: "t", name: "read", arguments: {} }];

const hosted = async (source: FakeSource) => ({
	source,
	session: await HostedSession.attach({ source, cwd: "/work/project" }),
});
const noticesOf = (session: HostedSession): string[] => {
	const { result } = session.subscribe(() => {}, 0, undefined);
	if (result.kind !== "snapshot") throw new Error("expected snapshot");
	return result.snapshot.notices.map(n => n.message);
};

describe("slash commands run for a window", () => {
	test("print to the caller, or to everyone when shared", async () => {
		const { source, session } = await hosted(new FakeSource());
		source.printed.set("/mcp list", "demo");
		expect(await session.command("/mcp list", false)).toBe("demo");
		expect(noticesOf(session)).toEqual([]);
		expect(await session.command("/mcp list", true)).toBe("");
		expect(noticesOf(session)).toEqual(["demo"]);
	});

	test("anything omp would pass to the model is refused", async () => {
		const { source, session } = await hosted(new FakeSource());
		await expect(session.command("/settings", false)).rejects.toThrow("/settings is not a command");
		await expect(session.command("/skill:review x", false)).rejects.toThrow("/skill:review is not a command");
		expect(source.prompts).toEqual([]);
	});
});

describe("! commands", () => {
	test("one at a time; the next may run once the first ended", async () => {
		const { source, session } = await hosted(new FakeSource());
		const first = Promise.withResolvers<{ exitCode?: number; cancelled: boolean; output: string }>();
		source.bashResult = first.promise;
		const running = session.bash("sleep 9", false);
		await expect(session.bash("ls", true)).rejects.toThrow("already running");
		first.resolve({ cancelled: true, output: "" });
		expect(await running).toEqual({ cancelled: true });
		source.bashResult = Promise.resolve({ exitCode: 0, cancelled: false, output: "a" });
		expect(await session.bash("ls", true)).toEqual({ exitCode: 0, cancelled: false });
		expect(source.bashCalls).toEqual([
			{ command: "sleep 9", exclude: false },
			{ command: "ls", exclude: true },
		]);
	});

	test("during a turn the output comes with the answer: omp records it only afterwards", async () => {
		const { source, session } = await hosted(new FakeSource());
		source.state.isStreaming = true;
		source.emit({ type: "agent_start" } as AgentSessionEvent);
		source.bashResult = Promise.resolve({ exitCode: 0, cancelled: false, output: "out" });
		expect(await session.bash("ls", false)).toEqual({ exitCode: 0, cancelled: false, pendingOutput: "out" });
	});
});

describe("session tree", () => {
	// u1 → a1(tool call only) → a2 → u2, and u1's sibling path a2 → u3 (current)
	const entries = [
		message("u1", null, "user", "first\n  question"),
		message("a1", "u1", "assistant", call),
		message("a2", "a1", "assistant", text("answer")),
		message("u2", "a2", "user", "left behind"),
		message("u3", "a2", "user", "current"),
	];

	test("lists messages with text, linked past what is left out, and marks the current branch", () => {
		expect(sessionTree(entries, "u3").map(n => [n.id, n.parentId, n.text, n.active])).toEqual([
			["u1", null, "first question", true],
			["a2", "u1", "answer", true],
			["u2", "a2", "left behind", false],
			["u3", "a2", "current", true],
		]);
	});

	test("going back shows the shorter branch before it answers, with the message to edit", async () => {
		const source = new FakeSource(entries);
		const { session } = await hosted(source);
		expect(await session.navigate("u3", false)).toEqual({ text: "asked before" });
		const { result } = session.subscribe(() => {}, 0, undefined);
		if (result.kind !== "snapshot") throw new Error("expected snapshot");
		expect(result.snapshot.entries.map(e => e.id)).toEqual(["u1", "a1", "a2"]);
	});
});

describe("omp settings", () => {
	const store = (answers: Record<string, unknown>) => {
		const calls: string[][] = [];
		return {
			calls,
			settings: ompSettings(async args => {
				calls.push(args);
				return answers[args[0]!];
			}),
		};
	};

	test("lists the menu's settings the installed omp knows, never a credential's value", async () => {
		const { settings } = store({
			list: {
				"compaction.enabled": { type: "boolean", value: true },
				"auth.broker.token": { type: "string", value: "hidden-menu-entry" },
				"hindsight.apiToken": { type: "string", value: "secret" },
				symbolPreset: { type: "enum", value: "nerd" },
			},
		});
		const listed = await settings.list("/w");
		expect(listed.map(s => s.id).toSorted()).toEqual(["compaction.enabled", "hindsight.apiToken", "symbolPreset"]);
		expect(listed.find(s => s.id === "hindsight.apiToken")).toMatchObject({ credential: true });
		expect(JSON.stringify(listed)).not.toContain("secret");
		expect(listed.find(s => s.id === "symbolPreset")!.options!.map(o => o.value)).toContain("nerd");
	});

	test("writes behind --, reports a layer that overrides it, and refuses credentials", async () => {
		const { calls, settings } = store({ set: { overriddenBy: "project" }, get: { value: 1 } });
		expect(await settings.write("/w", "temperature", "-1")).toEqual({
			value: 1,
			warning: "Saved to the global settings, but this project's settings override it here.",
		});
		expect(calls).toEqual([
			["set", "temperature", "--", "-1"],
			["get", "temperature"],
		]);
		await expect(settings.write("/w", "hindsight.apiToken", "x")).rejects.toThrow("credential");
		await expect(settings.write("/w", "auth.broker.url", "x")).rejects.toThrow("not in omp's settings menu");
	});
});
