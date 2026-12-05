import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { ActiveTool } from "@omp-web/protocol";
import { backgroundCalls } from "../src/lib/background-calls";

const NO_TOOLS: ReadonlyMap<string, ActiveTool> = new Map();

const started = (callId: string, jobId: string): SessionEntry => ({
	type: "message",
	id: `r-${callId}`,
	parentId: null,
	timestamp: "2026-12-01T00:00:00Z",
	message: {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: `Background job ${jobId} started` }],
		details: { async: { state: "running", jobId, type: "bash" } },
		isError: false,
		timestamp: 0,
	},
});

const delivery = (jobs: { jobId: string; status?: string }[]): SessionEntry => ({
	type: "custom_message",
	id: "delivery",
	parentId: null,
	timestamp: "2026-12-01T00:01:00Z",
	customType: "async-result",
	content: "",
	details: { jobs: jobs.map(job => ({ ...job, type: "bash" })) },
	display: true,
});

const asyncState = (entry: SessionEntry | undefined): unknown =>
	entry?.type === "message" && entry.message.role === "toolResult"
		? (entry.message.details as { async: { state: string } }).async.state
		: undefined;

describe("backgroundCalls", () => {
	test("a job still running in a live session: its call has no result and counts as an active tool", () => {
		const entries = [started("c1", "bg_1")];
		const out = backgroundCalls(entries, NO_TOOLS, true);
		expect(out.entries).toEqual([]);
		expect(out.activeTools.get("c1")).toMatchObject({ toolCallId: "c1", toolName: "bash", args: undefined });
	});

	test("progress omp sent after the call returned stays on the active tool", () => {
		const progress: ActiveTool = {
			toolCallId: "c1",
			toolName: "bash",
			args: {},
			partialResult: "line 1",
			startedAt: 1,
		};
		const tools = new Map([["c1", progress]]);
		const out = backgroundCalls([started("c1", "bg_1")], tools, true);
		expect(out.activeTools).toBe(tools);
		expect(out.entries).toEqual([]);
	});

	test("a delivered job settles its call's result with the delivered state", () => {
		const out = backgroundCalls(
			[
				started("c1", "bg_1"),
				started("c2", "bg_2"),
				delivery([{ jobId: "bg_1" }, { jobId: "bg_2", status: "failed" }]),
			],
			NO_TOOLS,
			true,
		);
		expect(asyncState(out.entries[0])).toBe("completed");
		expect(asyncState(out.entries[1])).toBe("failed");
		expect(
			out.entries[1]?.type === "message" &&
				out.entries[1].message.role === "toolResult" &&
				out.entries[1].message.isError,
		).toBe(true);
		expect(out.activeTools.size).toBe(0);
	});

	test("the final progress frame settles the call and retires the card its progress brought back", () => {
		const last: ActiveTool = {
			toolCallId: "c1",
			toolName: "bash",
			args: {},
			partialResult: { content: [], details: { async: { state: "cancelled", jobId: "bg_1" } } },
			detached: true,
			startedAt: 1,
		};
		const tools = new Map([["c1", last]]);
		const out = backgroundCalls([started("c1", "bg_1")], tools, true);
		expect(asyncState(out.entries[0])).toBe("cancelled");
		expect(out.activeTools.size).toBe(0);
		// The call's row not loaded (a long transcript's tail): no running card left at the bottom either.
		expect(backgroundCalls([], tools, true).activeTools.size).toBe(0);
	});

	test("a job poll that saw the job end settles the call", () => {
		const poll: SessionEntry = {
			type: "message",
			id: "poll",
			parentId: null,
			timestamp: "2026-12-01T00:02:00Z",
			message: {
				role: "toolResult",
				toolCallId: "p",
				toolName: "job",
				content: [],
				details: { jobs: [{ id: "bg_1", status: "completed" }] },
				isError: false,
				timestamp: 0,
			},
		};
		expect(asyncState(backgroundCalls([started("c1", "bg_1"), poll], NO_TOOLS, true).entries[0])).toBe("completed");
	});

	test("a session with nothing pending keeps an unreported job's result as recorded", () => {
		const entries = [started("c1", "bg_1")];
		const out = backgroundCalls(entries, NO_TOOLS, false);
		expect(out.entries).toBe(entries);
		expect(out.activeTools).toBe(NO_TOOLS);
	});

	test("a settled result keeps its identity across calls", () => {
		const entries = [started("c1", "bg_1"), delivery([{ jobId: "bg_1" }])];
		expect(backgroundCalls(entries, NO_TOOLS, true).entries[0]).toBe(
			backgroundCalls(entries, NO_TOOLS, true).entries[0],
		);
	});
});
