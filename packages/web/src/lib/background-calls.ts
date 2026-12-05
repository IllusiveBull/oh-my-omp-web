/**
 * Calls that start a background job, shown as running until the job ends.
 *
 * Such a call (`bash` with `async`, or one moved to the background past its deadline) returns at once: its recorded
 * result only says job `bg_N` started (`details.async.state: "running"`). Upstream's card counts any result as done, so
 * the call looked finished while its job ran, and its badge kept saying `async running` after the job ended. omp keeps
 * sending the call's progress after it returned (`tool_execution_update`, the last one carrying the job's final state)
 * and later reports the end: an `async-result` delivery, or a `job` poll that read it.
 *
 * Here, before the transcript sees them: a started call whose job is known to have ended gets that state on its result
 * (badge; `failed` tints it as an error), and the card its progress brought back (`detached`) goes away: the transcript
 * would draw it as running, at the bottom when the call's own row is not loaded. One whose job may still run (`live`:
 * the session works or has background work pending) loses its result and counts as an active tool, so its card spins
 * and shows the progress omp sends after the call returned. Otherwise the result stays as recorded: a job that never
 * reported its end cannot be running anymore.
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { SessionEntry, ToolResultMessage } from "@oh-my-pi/pi-wire";
import type { ActiveTool } from "@omp-web/protocol";

export interface BackgroundView {
	entries: readonly SessionEntry[];
	activeTools: ReadonlyMap<string, ActiveTool>;
}

const RUNNING = "running";

/** Rewritten results by original entry and final state: an unchanged entry keeps its identity across renders. */
const settledCache = new WeakMap<SessionEntry, Map<string, SessionEntry>>();

export function backgroundCalls(
	entries: readonly SessionEntry[],
	activeTools: ReadonlyMap<string, ActiveTool>,
	live: boolean,
): BackgroundView {
	const ended = endedJobs(entries, activeTools);
	let out: SessionEntry[] | null = null;
	let tools = withoutEndedJobs(activeTools, ended);
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		const result = startedJob(entry);
		let shown: SessionEntry | null = entry;
		if (result !== null) {
			const state = ended.get(result.job.jobId);
			if (state !== undefined) shown = settled(result, state);
			else if (live) {
				shown = null;
				const id = result.message.toolCallId;
				if (!(tools ?? activeTools).has(id)) {
					tools ??= new Map(activeTools);
					// `args` undefined: the card keeps the call's own arguments.
					tools.set(id, {
						toolCallId: id,
						toolName: result.message.toolName,
						args: undefined,
						startedAt: Date.parse(entry.timestamp) || 0,
					});
				}
			}
		}
		if (out === null) {
			if (shown === entry) continue;
			out = entries.slice(0, i);
		}
		if (shown !== null) out.push(shown);
	}
	return { entries: out ?? entries, activeTools: tools ?? activeTools };
}

/** Drops the cards that a job's progress brought back after its call returned once the job ended; null when none. */
function withoutEndedJobs(
	activeTools: ReadonlyMap<string, ActiveTool>,
	ended: ReadonlyMap<string, string>,
): Map<string, ActiveTool> | null {
	let tools: Map<string, ActiveTool> | null = null;
	for (const tool of activeTools.values()) {
		if (tool.detached !== true || !isRecord(tool.partialResult)) continue;
		const job = asyncOf(tool.partialResult.details);
		if (job && ended.has(job.jobId)) (tools ??= new Map(activeTools)).delete(tool.toolCallId);
	}
	return tools;
}

interface StartedJob {
	entry: Extract<SessionEntry, { type: "message" }>;
	message: ToolResultMessage;
	job: AsyncJob;
}

/** The result of a call that started a job, as recorded when it returned; null for any other entry. */
function startedJob(entry: SessionEntry): StartedJob | null {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return null;
	const job = asyncOf(entry.message.details);
	return job?.state === RUNNING ? { entry, message: entry.message, job } : null;
}

/** Final state by job id, from everything that reports a job's end. */
function endedJobs(
	entries: readonly SessionEntry[],
	activeTools: ReadonlyMap<string, ActiveTool>,
): Map<string, string> {
	const ended = new Map<string, string>();
	const end = (jobId: unknown, state: unknown): void => {
		if (typeof jobId === "string" && typeof state === "string" && state !== RUNNING) ended.set(jobId, state);
	};
	for (const entry of entries) {
		if (entry.type === "custom_message" && entry.customType === "async-result") {
			// A delivery reports finished jobs; older omp leaves `status` out.
			for (const job of jobsOf(entry.details)) end(job.jobId, job.status ?? "completed");
		} else if (entry.type === "message" && entry.message.role === "toolResult") {
			const job = asyncOf(entry.message.details);
			if (job) end(job.jobId, job.state);
			// `job` polls and cancels list the jobs they saw.
			for (const item of jobsOf(entry.message.details)) end(item.id ?? item.jobId, item.status);
		}
	}
	for (const tool of activeTools.values()) {
		const partial = tool.partialResult;
		const job = isRecord(partial) ? asyncOf(partial.details) : null;
		if (job) end(job.jobId, job.state);
	}
	return ended;
}

function settled({ entry, message, job }: StartedJob, state: string): SessionEntry {
	let byState = settledCache.get(entry);
	const cached = byState?.get(state);
	if (cached) return cached;
	const shown: SessionEntry = {
		...entry,
		message: {
			...message,
			details: { ...job.details, async: { ...job.async, state } },
			isError: message.isError || state === "failed",
		},
	};
	if (!byState) settledCache.set(entry, (byState = new Map()));
	byState.set(state, shown);
	return shown;
}

interface AsyncJob {
	details: Record<string, unknown>;
	async: Record<string, unknown>;
	state: string;
	jobId: string;
}

function asyncOf(details: unknown): AsyncJob | null {
	if (!isRecord(details) || !isRecord(details.async)) return null;
	const { state, jobId } = details.async;
	return typeof state === "string" && typeof jobId === "string"
		? { details, async: details.async, state, jobId }
		: null;
}

function jobsOf(details: unknown): { id?: unknown; jobId?: unknown; status?: unknown }[] {
	if (!isRecord(details) || !Array.isArray(details.jobs)) return [];
	return details.jobs.filter(isRecord);
}
