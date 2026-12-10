import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RpcBtwDeltaFrame, RpcBtwHistoryRecord } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { openReadonlySqlite } from "./antigravity-db";
import { ANTIGRAVITY_BTW_MARKER } from "./antigravity-sessions";

type BtwTurn = Omit<RpcBtwHistoryRecord, "id" | "leafId" | "followUps">;

/** Every occurrence of `from` in `bytes` replaced by the same-length `to`; `bytes` itself when there is none. */
function replaceBytes(bytes: Uint8Array, from: Uint8Array, to: Uint8Array): Uint8Array {
	let at = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(from);
	if (at < 0) return bytes;
	const out = Buffer.from(bytes);
	while (at >= 0) {
		out.set(to, at);
		at = out.indexOf(from, at + to.length);
	}
	return out;
}

/**
 * Copies the Antigravity conversation in `dbPath` (`conversations/<id>.db`) to a new conversation and returns its id.
 * agy offers no fork over ACP, so the copy is made on disk: a consistent snapshot of the database (`VACUUM INTO`, which
 * also takes what is still in its WAL), with the conversation's and its trajectories' ids replaced by fresh ones (UUIDs
 * of the same length, so the protobuf blobs that embed them stay valid). Its brain directory is created up front with
 * {@link ANTIGRAVITY_BTW_MARKER}, which keeps it out of the session list.
 */
export function forkAntigravityConversation(dbPath: string, sessionId: string, brainRoot: string): string {
	const forkId = crypto.randomUUID();
	const target = join(dirname(dbPath), `${forkId}.db`);
	const source = openReadonlySqlite(dbPath);
	if (!source) throw new Error(`cannot read Antigravity conversation ${sessionId}`);
	try {
		source.run("VACUUM INTO ?", [target]);
	} finally {
		source.close();
	}
	const db = new Database(target);
	try {
		const encoder = new TextEncoder();
		const swaps: [string, string][] = [[sessionId, forkId]];
		for (const row of db.query("SELECT trajectory_id FROM trajectory_meta").all()) {
			if (isRecord(row) && typeof row.trajectory_id === "string" && row.trajectory_id.length === forkId.length) {
				swaps.push([row.trajectory_id, crypto.randomUUID()]);
			}
		}
		const byteSwaps = swaps.map(([from, to]) => [encoder.encode(from), encoder.encode(to)] as const);
		db.transaction(() => {
			const tables = db
				.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
				.all();
			for (const table of tables) {
				if (!isRecord(table) || typeof table.name !== "string") continue;
				const name = `"${table.name.replaceAll('"', '""')}"`;
				for (const row of db.query(`SELECT rowid AS __rowid, * FROM ${name}`).all()) {
					if (!isRecord(row)) continue;
					for (const [column, value] of Object.entries(row)) {
						if (column === "__rowid") continue;
						let next = value;
						if (typeof value === "string") {
							for (const [from, to] of swaps) next = (next as string).replaceAll(from, to);
						} else if (value instanceof Uint8Array) {
							for (const [from, to] of byteSwaps) next = replaceBytes(next as Uint8Array, from, to);
						}
						if (next === value) continue;
						db.run(`UPDATE ${name} SET "${column.replaceAll('"', '""')}" = ? WHERE rowid = ?`, [
							next as string | Uint8Array,
							row.__rowid as number,
						]);
					}
				}
			}
		})();
	} catch (error) {
		db.close();
		removeAntigravityConversation(target, undefined);
		throw error;
	}
	db.close();
	const brainDir = join(brainRoot, forkId);
	mkdirSync(brainDir, { recursive: true });
	writeFileSync(join(brainDir, ANTIGRAVITY_BTW_MARKER), "");
	return forkId;
}

/** Deletes a forked conversation: its database (with WAL sidecars) and its brain directory. Best effort. */
export function removeAntigravityConversation(dbPath: string, brainDir: string | undefined): void {
	for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(file, { force: true });
	if (brainDir) rmSync(brainDir, { recursive: true, force: true });
}

/** What the side-question topics need from the session's ACP connection. */
export interface AntigravityBtwHost {
	request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
	notify(method: string, params: Record<string, unknown>): void;
	/** The session's id, its conversation database and brain root; undefined fields when agy has not written it yet. */
	session(): { sessionId: string; cwd: string; dbPath: string | undefined; leafId: string | null };
	onRecord(record: RpcBtwHistoryRecord): void;
	onDelta(frame: RpcBtwDeltaFrame): void;
}

interface Topic {
	record: RpcBtwHistoryRecord;
	forkId: string;
	dbPath: string;
	brainDir: string;
	/** `session/load` replays the copied history: nothing it streams belongs to an answer. */
	loading: boolean;
	running: boolean;
	cancelled: boolean;
}

const PREAMBLE =
	"[Side question, asked in a copy of this conversation that is discarded afterwards: answer it from what you already " +
	"know here. Do not use tools, do not change any files, do not start sub-agents.]\n\n";

/**
 * `/btw` side questions for an Antigravity session. Each topic forks the conversation ({@link
 * forkAntigravityConversation}) and asks in the copy over the session's own ACP connection, so the answer sees the
 * whole conversation (and agy's prompt cache) while the session's transcript stays untouched; follow-ups continue in
 * the same copy. Copies are deleted when the session stops. Topics live as long as the session's process.
 */
export class AntigravityBtw {
	#topics = new Map<string, Topic>();
	#byFork = new Map<string, Topic>();

	constructor(private readonly host: AntigravityBtwHost) {}

	/** Whether ACP session `sessionId` is one of the forks. */
	owns(sessionId: string): boolean {
		return this.#byFork.has(sessionId);
	}

	/** A `session/update` of fork `sessionId`: the answer's text. */
	update(sessionId: string, update: Record<string, unknown>): void {
		const topic = this.#byFork.get(sessionId);
		if (!topic || topic.loading || !topic.running || update.sessionUpdate !== "agent_message_chunk") return;
		const content = isRecord(update.content) ? update.content : undefined;
		const delta = content?.type === "text" && typeof content.text === "string" ? content.text : "";
		if (!delta) return;
		const turn = this.#turn(topic);
		turn.answer += delta;
		this.host.onDelta({ type: "btw_delta", recordId: topic.record.id, delta });
	}

	history(): RpcBtwHistoryRecord[] {
		return [...this.#topics.values()].map(topic => structuredClone(topic.record)).reverse();
	}

	/** Starts a topic, or a follow-up in `recordId`; resolves with the running topic, the answer streams after. */
	async ask(question: string, recordId?: string): Promise<RpcBtwHistoryRecord> {
		const now = Date.now();
		const turn: BtwTurn = { question, answer: "", status: "running", createdAt: now, updatedAt: now };
		let topic: Topic;
		if (recordId !== undefined) {
			const existing = this.#topics.get(recordId);
			if (!existing) throw new Error(`unknown side question: ${recordId}`);
			if (existing.running) throw new Error("this side question is still being answered");
			existing.record.followUps = [...(existing.record.followUps ?? []), turn];
			existing.record.updatedAt = now;
			topic = existing;
		} else {
			const { sessionId, dbPath, leafId } = this.host.session();
			if (!dbPath) throw new Error("Antigravity has not saved this conversation yet; send a message first.");
			const brainDir = join(dirname(dirname(dbPath)), "brain");
			const forkId = forkAntigravityConversation(dbPath, sessionId, brainDir);
			topic = {
				record: { ...turn, id: crypto.randomUUID(), leafId },
				forkId,
				dbPath: join(dirname(dbPath), `${forkId}.db`),
				brainDir: join(brainDir, forkId),
				loading: true,
				running: false,
				cancelled: false,
			};
			this.#topics.set(topic.record.id, topic);
			this.#byFork.set(forkId, topic);
		}
		topic.running = true;
		topic.cancelled = false;
		this.host.onRecord(structuredClone(topic.record));
		void this.#answer(topic, question);
		return structuredClone(topic.record);
	}

	/** Cancels `recordId`'s running answer, or any running one. */
	async cancel(recordId?: string): Promise<boolean> {
		const topic =
			recordId !== undefined
				? this.#topics.get(recordId)
				: [...this.#topics.values()].find(candidate => candidate.running);
		if (!topic?.running) return false;
		topic.cancelled = true;
		if (!topic.loading) this.host.notify("session/cancel", { sessionId: topic.forkId });
		return true;
	}

	/** Closes the forks in agy (before its process goes, so it lets go of their files). */
	async close(): Promise<void> {
		await Promise.all(
			[...this.#byFork.keys()].map(sessionId =>
				this.host.request("session/close", { sessionId }, 1500).catch(() => {}),
			),
		);
	}

	/** Deletes the forks from disk (once agy's process is gone). */
	remove(): void {
		for (const topic of this.#byFork.values()) {
			try {
				removeAntigravityConversation(topic.dbPath, topic.brainDir);
			} catch {
				// Still locked or already gone: the marker keeps a leftover out of the session list.
			}
		}
		this.#byFork.clear();
		for (const topic of this.#topics.values()) if (topic.running) this.#finish(topic, "interrupted");
	}

	async #answer(topic: Topic, question: string): Promise<void> {
		const { cwd } = this.host.session();
		try {
			if (topic.loading) {
				await this.host.request("session/load", { sessionId: topic.forkId, cwd, mcpServers: [] });
				topic.loading = false;
				if (topic.cancelled) {
					this.#finish(topic, "cancelled");
					return;
				}
			}
			const result = await this.host.request(
				"session/prompt",
				{ sessionId: topic.forkId, prompt: [{ type: "text", text: `${PREAMBLE}${question}` }] },
				0,
			);
			const cancelled = topic.cancelled || (isRecord(result) && result.stopReason === "cancelled");
			this.#finish(topic, cancelled ? "cancelled" : "complete");
		} catch (error) {
			topic.loading = false;
			this.#finish(topic, "error", error instanceof Error ? error.message : String(error));
		}
	}

	#turn(topic: Topic): BtwTurn {
		return topic.record.followUps?.at(-1) ?? topic.record;
	}

	#finish(topic: Topic, status: BtwTurn["status"], error?: string): void {
		if (!topic.running) return;
		topic.running = false;
		const turn = this.#turn(topic);
		turn.status = status;
		turn.updatedAt = Date.now();
		if (error !== undefined) turn.error = error;
		topic.record.updatedAt = turn.updatedAt;
		this.host.onRecord(structuredClone(topic.record));
	}
}
