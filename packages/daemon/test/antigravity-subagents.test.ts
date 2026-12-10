import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forkAntigravityConversation, removeAntigravityConversation } from "../src/antigravity-btw";
import { ANTIGRAVITY_BTW_MARKER, scanAntigravityConversations } from "../src/antigravity-sessions";
import { AntigravitySubagents } from "../src/antigravity-subagents";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "agy-sub-"));
	dirs.push(dir);
	return dir;
}

const PARENT = "11111111-1111-4111-8111-111111111111";
const RUNNER = "22222222-2222-4222-8222-222222222222";
const RUNNER_2 = "33333333-3333-4333-8333-333333333333";
const READER = "44444444-4444-4444-8444-444444444444";
const FORK = "55555555-5555-4555-8555-555555555555";

function writeTranscript(brain: string, id: string, records: Record<string, unknown>[]): string {
	const dir = join(brain, id, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "transcript.jsonl");
	writeFileSync(path, records.map(record => `${JSON.stringify(record)}\n`).join(""));
	return path;
}

function registerSubagent(brain: string, parent: string, child: string, role: string, spawnStepIndex: number): void {
	const dir = join(brain, parent, ".system_generated", "subagents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${child}.json`),
		JSON.stringify({
			conversationId: child,
			subagentDescriptor: { typeName: "self", role },
			state: "SUBAGENT_STATE_ALIVE",
			spawnStepIndex,
		}),
	);
}

const taskRecord = (task: string, at: string) => ({
	step_index: 0,
	source: "SYSTEM",
	type: "SYSTEM_MESSAGE",
	status: "DONE",
	created_at: at,
	content: `<SYSTEM_MESSAGE>\n[Message] sender=${PARENT} priority=MESSAGE_PRIORITY_HIGH content=${task}\n</SYSTEM_MESSAGE>`,
});

const toolCall = (at: string) => ({
	step_index: 1,
	source: "MODEL",
	type: "PLANNER_RESPONSE",
	status: "DONE",
	created_at: at,
	model: "gemini-4-neon-high",
	input_tokens: 100,
	cache_read_tokens: 50,
	output_tokens: 20,
	tool_calls: [{ name: "run_command", args: { CommandLine: '"echo hi"' } }],
});

const answer = (at: string, content: string) => ({
	step_index: 3,
	source: "MODEL",
	type: "PLANNER_RESPONSE",
	status: "DONE",
	created_at: at,
	model: "gemini-4-neon-high",
	input_tokens: 10,
	output_tokens: 5,
	content,
});

/** A session that spawned two sub-agents with the same role, the first of which spawned one of its own. */
function writeTree(brain: string): { startedAt: number } {
	const old = "2026-01-01T00:00:00Z";
	const now = new Date().toISOString();
	writeTranscript(brain, PARENT, [
		{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: old, content: "do things" },
		answer(old, "spawning"),
	]);
	registerSubagent(brain, PARENT, RUNNER, "Command Runner", 2);
	registerSubagent(brain, PARENT, RUNNER_2, "Command Runner", 5);
	writeTranscript(brain, RUNNER, [
		taskRecord("Run echo hi", now),
		toolCall(now),
		{ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: now, content: "hi" },
		answer(now, "It printed hi.\nDone."),
	]);
	writeTranscript(brain, RUNNER_2, [taskRecord("Run a long job", now), toolCall(now)]);
	registerSubagent(brain, RUNNER, READER, "deep reader", 1);
	const readerPath = writeTranscript(brain, READER, [taskRecord("Read it", old), toolCall(old)]);
	const longAgo = new Date(Date.parse(old));
	utimesSync(readerPath, longAgo, longAgo);
	return { startedAt: Date.now() - 60_000 };
}

describe("Antigravity sub-agents", () => {
	test("the session list leaves out sub-agent conversations and /btw forks", () => {
		const brain = join(tempRoot(), "brain");
		writeTree(brain);
		writeTranscript(brain, FORK, [answer("2026-01-01T00:00:00Z", "side answer")]);
		writeFileSync(join(brain, FORK, ANTIGRAVITY_BTW_MARKER), "");
		expect(scanAntigravityConversations({ brainDirs: [brain] }).map(c => c.id)).toEqual([PARENT]);
	});

	test("lists nested sub-agents by role with their status and totals", () => {
		const brain = join(tempRoot(), "brain");
		const { startedAt } = writeTree(brain);
		const subagents = new AntigravitySubagents(startedAt);
		const list = subagents.list(join(brain, PARENT), Date.now());
		expect(list.map(s => [s.id, s.status, s.task])).toEqual([
			["CommandRunner", "completed", "Run echo hi"],
			["CommandRunner.DeepReader", "aborted", "Read it"],
			["CommandRunner2", "running", "Run a long job"],
		]);
		expect(list[0]?.progress).toMatchObject({
			requests: 2,
			toolCount: 1,
			tokens: 135,
			lastIntent: "It printed hi.",
			resolvedModel: "antigravity/gemini-4-neon-high",
		});
		expect(list[2]?.progress?.currentTool).toBe("run_command");
		expect(list[0]?.progress?.currentTool).toBeUndefined();
	});

	test("publishes only the sub-agents that changed", () => {
		const brain = join(tempRoot(), "brain");
		const { startedAt } = writeTree(brain);
		const subagents = new AntigravitySubagents(startedAt);
		const dir = join(brain, PARENT);
		expect(subagents.changed(dir, Date.now())).toHaveLength(3);
		expect(subagents.changed(dir, Date.now() + 5_000)).toHaveLength(0);
		const later = new Date(Date.now() + 1_000).toISOString();
		appendFileSync(
			join(brain, RUNNER_2, ".system_generated", "logs", "transcript.jsonl"),
			`${JSON.stringify(answer(later, "finished"))}\n`,
		);
		const changed = subagents.changed(dir, Date.now());
		expect(changed.map(p => [p.progress.id, p.progress.status])).toEqual([["CommandRunner2", "completed"]]);
	});

	test("reads a sub-agent's transcript from an entry cursor", () => {
		const brain = join(tempRoot(), "brain");
		const { startedAt } = writeTree(brain);
		const subagents = new AntigravitySubagents(startedAt);
		subagents.list(join(brain, PARENT), Date.now());
		const first = subagents.transcript("CommandRunner2", 0, brain);
		expect(first.entries.length).toBeGreaterThan(0);
		expect(first.reset).toBe(false);
		expect(subagents.transcript("CommandRunner2", first.nextByte, brain).entries).toEqual([]);
		appendFileSync(
			join(brain, RUNNER_2, ".system_generated", "logs", "transcript.jsonl"),
			`${JSON.stringify(answer(new Date().toISOString(), "all done"))}\n`,
		);
		const next = subagents.transcript("CommandRunner2", first.nextByte, brain);
		expect(next.fromByte).toBe(first.nextByte);
		expect(JSON.stringify(next.entries)).toContain("all done");
		expect(subagents.transcript("CommandRunner2", 999, brain)).toMatchObject({ reset: true, fromByte: 0 });
		expect(() => subagents.transcript("Nobody", 0, brain)).toThrow(/unknown/);
	});
});

describe("Antigravity /btw forks", () => {
	test("copies a conversation, WAL included, under fresh ids and hides its brain directory", () => {
		const root = tempRoot();
		const conversations = join(root, "conversations");
		mkdirSync(conversations);
		const dbPath = join(conversations, `${PARENT}.db`);
		const trajectory = "66666666-6666-4666-8666-666666666666";
		const source = new Database(dbPath);
		source.run("PRAGMA journal_mode = WAL");
		source.run("PRAGMA wal_autocheckpoint = 0");
		source.run("CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text)");
		source.run("CREATE TABLE steps (idx integer PRIMARY KEY, payload blob)");
		source.run("INSERT INTO trajectory_meta VALUES (?, ?)", [trajectory, PARENT]);
		const payload = new TextEncoder().encode(`\x0a\x24${PARENT}\x12\x24${trajectory}\x1a\x02ok${PARENT}`);
		source.run("INSERT INTO steps VALUES (0, ?)", [payload]);
		try {
			expect(existsSync(`${dbPath}-wal`)).toBe(true);
			const forkId = forkAntigravityConversation(dbPath, PARENT, join(root, "brain"));
			const forkPath = join(conversations, `${forkId}.db`);
			const fork = new Database(forkPath, { readonly: true });
			const meta = fork.query("SELECT trajectory_id, cascade_id FROM trajectory_meta").get() as {
				trajectory_id: string;
				cascade_id: string;
			};
			const step = fork.query("SELECT payload FROM steps").get() as { payload: Uint8Array };
			fork.close();
			expect(meta.cascade_id).toBe(forkId);
			expect(meta.trajectory_id).not.toBe(trajectory);
			expect(meta.trajectory_id).toHaveLength(trajectory.length);
			const text = new TextDecoder().decode(step.payload);
			expect(text).toBe(`\x0a\x24${forkId}\x12\x24${meta.trajectory_id}\x1a\x02ok${forkId}`);
			// The session itself is untouched.
			expect(source.query("SELECT cascade_id FROM trajectory_meta").get()).toEqual({ cascade_id: PARENT });
			expect(existsSync(join(root, "brain", forkId, ANTIGRAVITY_BTW_MARKER))).toBe(true);

			removeAntigravityConversation(forkPath, join(root, "brain", forkId));
			expect(existsSync(forkPath)).toBe(false);
			expect(existsSync(join(root, "brain", forkId))).toBe(false);
		} finally {
			source.close();
		}
	});
});
