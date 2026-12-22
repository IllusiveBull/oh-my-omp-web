import type { AssistantMessage, SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";

/** A draft that runs in the shell, as in omp's editor: `!command`, or `!!command` to keep it from the model. */
export interface ShellCommand {
	command: string;
	/** Runs and is recorded, but the model never sees it. */
	exclude: boolean;
}

export function parseShellCommand(message: string): ShellCommand | null {
	const text = message.trim();
	if (!text.startsWith("!")) return null;
	const exclude = text.startsWith("!!");
	return { command: text.slice(exclude ? 2 : 1).trim(), exclude };
}

/** omp's record of a `!` command: a message role of its own, beyond the wire's message types. */
interface BashExecution {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode?: number;
	cancelled: boolean;
	timestamp: number;
	excludeFromContext?: boolean;
}

function bashExecutionOf(entry: SessionEntry): BashExecution | null {
	if (entry.type !== "message") return null;
	const message = entry.message as { role: string };
	return message.role === "bashExecution" ? (message as BashExecution) : null;
}

/** The draft that ran the recorded command, for the prompt history; null for other entries. */
export function shellDraftOf(entry: SessionEntry): string | null {
	const run = bashExecutionOf(entry);
	return run && `${run.excludeFromContext ? "!!" : "!"}${run.command}`;
}

/** A recorded `!` command as a `bash` tool card that says who ran it; null for other entries. */
export function shellCard(entry: SessionEntry): SessionEntry[] | null {
	const run = bashExecutionOf(entry);
	if (!run) return null;
	const { id, parentId, timestamp } = entry;
	const callId = `${id}/run`;
	const failed = run.cancelled || (run.exitCode !== undefined && run.exitCode !== 0);
	const ending = run.cancelled ? "[stopped]" : failed ? `[exit code ${run.exitCode}]` : "";
	const call: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: callId,
				name: "bash",
				intent: run.excludeFromContext ? "You ran this (hidden from the model)" : "You ran this",
				arguments: { command: run.command },
			},
		],
		model: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
		stopReason: "stop",
		timestamp: run.timestamp,
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: [run.output.trimEnd(), ending].filter(Boolean).join("\n") }],
		isError: failed,
		timestamp: run.timestamp,
	};
	return [
		{ type: "message", id, parentId, timestamp, message: call },
		{ type: "message", id: callId, parentId: id, timestamp, message: result },
	];
}
