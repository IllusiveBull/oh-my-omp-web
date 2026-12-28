import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PermissionMode } from "@omp-web/protocol";

/** How long a session's agent has worked (ms): the state behind the status line's time. */
export interface RunTime {
	/** All finished run windows, plus `carriedMs`. */
	activeMs: number;
	/** The last finished run. */
	lastRunMs?: number;
	/** When the open run window started (epoch ms). */
	activeSince?: number;
	/** What the open run had worked before a daemon restart cut it off. */
	carriedMs?: number;
}

/** `time` with its open window, if any, closed at `end`; `interruptedMs` is then the length of the run cut off. */
export function closeRunTime(time: RunTime, end: number): { time: RunTime; interruptedMs: number } {
	if (time.activeSince === undefined) return { time, interruptedMs: 0 };
	const windowMs = Math.max(0, end - time.activeSince);
	const interruptedMs = (time.carriedMs ?? 0) + windowMs;
	return { time: { activeMs: time.activeMs + windowMs, lastRunMs: interruptedMs }, interruptedMs };
}

/** A session this daemon hosts, as far as hosting it again after a restart needs it (its cwd and file are on disk). */
export interface OpenSession {
	/** The hosted session's stable id. */
	id: string;
	/** The session id currently written; differs from `id` once omp moved the conversation to a sibling file. */
	sessionId: string;
	/** Antigravity only: the approval policy in force, so a restart never loosens it to the default. */
	permissionMode?: PermissionMode;
	/** This machine used a credential broker: omp must not be started again before the broker answers. */
	broker?: true;
	/** A run was in progress: it is continued once the session is hosted again. */
	running?: true;
	/** When that run was itself continued after a restart (ms); absent when a client started it. */
	continuedAt?: number;
	/** Absent before the first run. */
	time?: RunTime;
	/** When an orderly shutdown cut the open run off (epoch ms); absent after a kill. */
	stoppedAt?: number;
}

function isOpenSession(value: unknown): value is OpenSession {
	return (
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"sessionId" in value &&
		typeof value.sessionId === "string"
	);
}

/**
 * The sessions to host again when the daemon starts (`open-sessions.json` in the state dir). Written on every change,
 * not at shutdown, so a killed daemon restores them too. Without a file it lives in memory only. It is a convenience:
 * an unreadable or unwritable file is reported and never stops the daemon.
 */
export class OpenSessions {
	readonly #sessions = new Map<string, OpenSession>();

	constructor(private readonly file?: string) {
		if (file === undefined) return;
		try {
			const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (!Array.isArray(parsed) || !parsed.every(isOpenSession)) throw new Error("not a list of open sessions");
			for (const session of parsed) this.#sessions.set(session.id, session);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
			console.warn(`omp-webd: warning: ${file} cannot be read, no session is reopened: ${String(error)}`);
		}
	}

	list(): OpenSession[] {
		return [...this.#sessions.values()];
	}

	get(id: string): OpenSession | undefined {
		return this.#sessions.get(id);
	}

	set(session: OpenSession): void {
		if (JSON.stringify(this.#sessions.get(session.id)) === JSON.stringify(session)) return;
		this.#sessions.set(session.id, session);
		this.#save();
	}

	delete(id: string): void {
		if (this.#sessions.delete(id)) this.#save();
	}

	#save(): void {
		if (this.file === undefined) return;
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			const tmp = `${this.file}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify(this.list())}\n`);
			renameSync(tmp, this.file);
		} catch (error) {
			console.warn(`omp-webd: warning: cannot save the open sessions: ${String(error)}`);
		}
	}
}
