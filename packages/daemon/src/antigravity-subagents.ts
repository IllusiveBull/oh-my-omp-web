import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
	RpcSubagentMessagesResult,
	RpcSubagentProgressFrame,
	RpcSubagentSnapshot,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord } from "@oh-my-pi/pi-utils";
import { antigravityCallCostUsd } from "./antigravity-pricing";
import {
	antigravitySubagentRegistry,
	findAntigravityTranscript,
	loadAntigravityTranscript,
} from "./antigravity-sessions";

/** One `<id>.json` of a conversation's sub-agent registry, as agy writes it. */
interface RegistryRecord {
	conversationId: string;
	typeName: string;
	role: string;
	state: string;
	spawnStepIndex: number;
}

/** What a sub-agent's `transcript.jsonl` says about its run. */
interface TranscriptSummary {
	startedAt: number;
	lastAt: number;
	task: string;
	requests: number;
	tools: number;
	tokens: number;
	cost: number;
	model?: string;
	/** Its last record is a model response that called no tool: it answered and waits. */
	answered: boolean;
	lastTool?: string;
	lastText?: string;
}

interface Tracked {
	name: string;
	index: number;
	transcriptPath: string | undefined;
}

const ALIVE = "SUBAGENT_STATE_ALIVE";
/** The task agy hands a sub-agent: its first record, a system message from the parent. */
const TASK_RE = /content=([\s\S]*?)\r?\n<\/SYSTEM_MESSAGE>/;

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

function readRegistryRecord(file: string): RegistryRecord | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(raw) || typeof raw.conversationId !== "string" || !raw.conversationId) return undefined;
	const descriptor = isRecord(raw.subagentDescriptor) ? raw.subagentDescriptor : {};
	return {
		conversationId: raw.conversationId,
		typeName: typeof descriptor.typeName === "string" ? descriptor.typeName : "",
		role: typeof descriptor.role === "string" ? descriptor.role : "",
		state: typeof raw.state === "string" ? raw.state : "",
		spawnStepIndex: typeof raw.spawnStepIndex === "number" ? raw.spawnStepIndex : 0,
	};
}

function summarize(raw: string, fallbackMs: number): TranscriptSummary {
	const summary: TranscriptSummary = {
		startedAt: fallbackMs,
		lastAt: fallbackMs,
		task: "",
		requests: 0,
		tools: 0,
		tokens: 0,
		cost: 0,
		answered: false,
	};
	let first = true;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(record)) continue;
		const at = typeof record.created_at === "string" ? Date.parse(record.created_at) : Number.NaN;
		if (!Number.isNaN(at)) {
			if (first) summary.startedAt = at;
			summary.lastAt = at;
		}
		if (first && typeof record.content === "string") summary.task = TASK_RE.exec(record.content)?.[1]?.trim() ?? "";
		first = false;
		if (record.type !== "PLANNER_RESPONSE") {
			summary.answered = false;
			continue;
		}
		const calls = Array.isArray(record.tool_calls) ? record.tool_calls.filter(isRecord) : [];
		const model = typeof record.model === "string" && record.model ? record.model : summary.model;
		const input = num(record.input_tokens);
		const output = num(record.output_tokens);
		summary.requests++;
		summary.tools += calls.length;
		summary.tokens += input + output;
		summary.model = model;
		if (model) {
			summary.cost += antigravityCallCostUsd({
				model,
				uncachedInputTokens: input,
				cachedInputTokens: num(record.cache_read_tokens),
				cacheCreationTokens: 0,
				outputTokens: output,
				timestampMs: Number.isNaN(at) ? null : at,
			});
		}
		const lastCall = calls.at(-1);
		if (lastCall && typeof lastCall.name === "string") summary.lastTool = lastCall.name;
		if (typeof record.content === "string" && record.content.trim()) summary.lastText = record.content.trim();
		summary.answered = calls.length === 0;
	}
	return summary;
}

/** The registry's role as an agent name, the way omp names its sub-agents: `Command Runner` → `CommandRunner`. */
function baseName(record: RegistryRecord): string {
	const words = (record.role || record.typeName).match(/[\p{L}\p{N}]+/gu) ?? [];
	const name = words.map(word => word[0]!.toUpperCase() + word.slice(1)).join("");
	return name || "Subagent";
}

/**
 * The sub-agents of one Antigravity session. agy runs each as a conversation of its own beside the session's
 * (`<brain>/<child id>/`) and lists them in the parent's `.system_generated/subagents/`; nested ones are found the same
 * way under their parent. They are shown as omp shows its own: named after their role (`Parent.Child` when nested),
 * with their transcript's totals.
 */
export class AntigravitySubagents {
	/** Names given so far by conversation id: a name never changes once the panel has shown it. */
	#names = new Map<string, Tracked>();
	#taken = new Set<string>();
	/** Transcript summaries by path, kept while the file is unchanged. */
	#summaries = new Map<string, { size: number; mtimeMs: number; summary: TranscriptSummary }>();
	/** The last payload published per agent, so a poll publishes only what changed. */
	#published = new Map<string, string>();

	/** @param startedAt when the agy process that runs the session started: an unfinished sub-agent older than it is dead. */
	constructor(private readonly startedAt: number) {}

	/** Every sub-agent the session in `sessionDir` (`<brain>/<id>`) spawned, nested ones included, oldest first. */
	list(sessionDir: string, now: number): RpcSubagentSnapshot[] {
		const out: RpcSubagentSnapshot[] = [];
		this.#walk(sessionDir, undefined, now, out, new Set());
		return out;
	}

	/** The payloads of the sub-agents that changed since the last call (all of them after {@link reset}). */
	changed(sessionDir: string, now: number): RpcSubagentProgressFrame["payload"][] {
		const out: RpcSubagentProgressFrame["payload"][] = [];
		for (const snapshot of this.list(sessionDir, now)) {
			if (!snapshot.progress) continue;
			const payload: RpcSubagentProgressFrame["payload"] = {
				index: snapshot.index,
				agent: snapshot.agent,
				agentSource: snapshot.agentSource,
				task: snapshot.task ?? snapshot.progress.task,
				progress: snapshot.progress,
				sessionFile: snapshot.sessionFile,
			};
			// A running agent's duration grows on every poll: compare without it.
			const key = JSON.stringify({ ...payload, progress: { ...payload.progress, durationMs: 0 } });
			if (this.#published.get(snapshot.id) === key) continue;
			this.#published.set(snapshot.id, key);
			out.push(payload);
		}
		return out;
	}

	/** Forgets what was published: the next {@link changed} reports every agent. */
	reset(): void {
		this.#published.clear();
	}

	/**
	 * The sub-agent `name`'s transcript as entries. `fromByte` counts entries, not bytes: agy's transcript is re-read as a
	 * whole and its entries only ever grow at the end.
	 */
	transcript(name: string, fromByte: number, cwd: string): RpcSubagentMessagesResult {
		const tracked = [...this.#names.values()].find(item => item.name === name);
		if (!tracked) throw new Error(`unknown Antigravity sub-agent: ${name}`);
		if (!tracked.transcriptPath) throw new Error(`Antigravity sub-agent ${name} has no transcript yet`);
		const { entries } = loadAntigravityTranscript(tracked.transcriptPath, { cwd, hydrateLocalReads: true });
		const reset = fromByte > entries.length;
		const start = reset ? 0 : fromByte;
		return {
			sessionFile: tracked.transcriptPath,
			fromByte: start,
			nextByte: entries.length,
			reset,
			entries: entries.slice(start) as unknown as FileEntry[],
			messages: [],
		};
	}

	#walk(
		sessionDir: string,
		parent: string | undefined,
		now: number,
		out: RpcSubagentSnapshot[],
		seen: Set<string>,
	): void {
		const registry = antigravitySubagentRegistry(sessionDir);
		let files: string[];
		try {
			files = readdirSync(registry).filter(name => name.endsWith(".json"));
		} catch {
			return;
		}
		const records = files
			.map(file => readRegistryRecord(join(registry, file)))
			.filter((record): record is RegistryRecord => record !== undefined && !seen.has(record.conversationId))
			.toSorted((a, b) => a.spawnStepIndex - b.spawnStepIndex || (a.conversationId < b.conversationId ? -1 : 1));
		const brain = dirname(sessionDir);
		for (const record of records) {
			seen.add(record.conversationId);
			const childDir = join(brain, record.conversationId);
			const tracked = this.#track(record, parent, findAntigravityTranscript(childDir));
			out.push(this.#snapshot(record, tracked, now));
			this.#walk(childDir, tracked.name, now, out, seen);
		}
	}

	#track(record: RegistryRecord, parent: string | undefined, transcriptPath: string | undefined): Tracked {
		const known = this.#names.get(record.conversationId);
		if (known) {
			known.transcriptPath ??= transcriptPath;
			return known;
		}
		const base = parent ? `${parent}.${baseName(record)}` : baseName(record);
		let name = base;
		for (let n = 2; this.#taken.has(name); n++) name = `${base}${n}`;
		this.#taken.add(name);
		const tracked: Tracked = { name, index: this.#names.size, transcriptPath };
		this.#names.set(record.conversationId, tracked);
		return tracked;
	}

	#summary(path: string | undefined, now: number): TranscriptSummary | undefined {
		if (!path) return undefined;
		let size: number;
		let mtimeMs: number;
		try {
			({ size, mtimeMs } = statSync(path));
		} catch {
			return undefined;
		}
		const cached = this.#summaries.get(path);
		if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.summary;
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch {
			return cached?.summary;
		}
		const summary = summarize(raw, mtimeMs || now);
		summary.lastAt = Math.max(summary.lastAt, mtimeMs);
		this.#summaries.set(path, { size, mtimeMs, summary });
		return summary;
	}

	#snapshot(record: RegistryRecord, tracked: Tracked, now: number): RpcSubagentSnapshot {
		const summary = this.#summary(tracked.transcriptPath, now);
		const startedAt = summary?.startedAt ?? now;
		const lastAt = summary?.lastAt ?? now;
		// agy runs sub-agents inside its own process: one still working when an earlier process ended was cut off.
		const status =
			summary?.answered === true
				? "completed"
				: record.state === ALIVE && lastAt >= this.startedAt
					? "running"
					: "aborted";
		const running = status === "running";
		const task = summary?.task ?? "";
		return {
			id: tracked.name,
			index: tracked.index,
			agent: record.typeName || "subagent",
			agentSource: "bundled",
			description: record.role || undefined,
			status,
			task,
			sessionFile: tracked.transcriptPath,
			lastUpdate: running ? now : lastAt,
			progress: {
				index: tracked.index,
				id: tracked.name,
				agent: record.typeName || "subagent",
				agentSource: "bundled",
				status,
				task,
				description: record.role || undefined,
				lastIntent: summary?.lastText?.split("\n", 1)[0]?.slice(0, 200),
				currentTool: running ? summary?.lastTool : undefined,
				recentTools: [],
				recentOutput: [],
				toolCount: summary?.tools ?? 0,
				requests: summary?.requests ?? 0,
				tokens: summary?.tokens ?? 0,
				cost: summary?.cost ?? 0,
				durationMs: Math.max(0, (running ? now : lastAt) - startedAt),
				resolvedModel: summary?.model ? `antigravity/${summary.model}` : undefined,
			},
		};
	}
}
