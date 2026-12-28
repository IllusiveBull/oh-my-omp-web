import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { PermissionMode, SessionStatus } from "@omp-web/protocol";
import { SessionManager, type SessionSpec } from "../src/manager";
import { OpenSessions } from "../src/open-sessions";
import { FakeSource } from "./fake-source";
import { turns, writeSessionFile } from "./session-files";

const T0 = Date.parse("2026-11-01T10:00:00.000Z");
let root: string;
let sessionDir: string;
let project: string;
let file: string;
let held: Set<string>;
let specs: SessionSpec[];
let failing: boolean;
let managers: SessionManager[];
/** Called with the ids of every lease probe, before it answers. */
let onProbe: (ids: readonly string[]) => void;
/** Called when an omp process is started, before it is up. */
let onStart: () => void;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ompweb-reopen-"));
	sessionDir = join(root, "sessions");
	project = join(root, "project");
	file = join(root, "state", "open-sessions.json");
	mkdirSync(project, { recursive: true });
	held = new Set();
	specs = [];
	failing = false;
	managers = [];
	onProbe = () => {};
	onStart = () => {};
});
afterEach(async () => {
	for (const manager of managers) await manager.closeAll();
	rmSync(root, { recursive: true, force: true });
});

/** A daemon run. The fake omp reports the id its session file is named after. */
function run(createGate: Promise<void> = Promise.resolve()): SessionManager {
	const manager = new SessionManager({
		ompPath: "unused",
		sessionDir,
		resolveCwd: async cwd => cwd,
		open: new OpenSessions(file),
		probeLeases: async ids => {
			onProbe(ids);
			return { held: new Set(ids.filter(id => held.has(id))), unknown: new Set() };
		},
		createSource: async spec => {
			specs.push(spec);
			onStart();
			await createGate;
			if (failing) throw new Error("omp exited with code 1");
			const source = new FakeSource([], spec.resume ? basename(spec.resume, ".jsonl").split("_")[1] : "NEW");
			source.state.sessionFile = spec.resume;
			return source;
		},
	});
	managers.push(manager);
	return manager;
}

const seed = (id: string): string =>
	writeSessionFile(sessionDir, {
		id,
		created: new Date(T0).toISOString(),
		cwd: project,
		entries: turns(id, ["question", "answer"], T0 + 1000),
	});

const hosted = (manager: SessionManager): string[] =>
	manager
		.list()
		.filter(s => s.access === "hosted")
		.map(s => s.id)
		.toSorted();
const recorded = (): string[] =>
	new OpenSessions(file)
		.list()
		.map(s => s.id)
		.toSorted();

/** One run that hosts `ids`, then shuts down. */
async function previousRun(...ids: string[]): Promise<void> {
	const manager = run();
	for (const id of ids) {
		seed(id);
		await manager.resume(id, true);
	}
	await manager.closeAll();
	specs = [];
}

describe("sessions open when the daemon stopped", () => {
	test("are hosted again, keeping their last activity; closed, deleted and never written ones are not", async () => {
		const first = run();
		for (const id of ["A", "B", "CLOSED", "DELETED"]) {
			seed(id);
			await first.resume(id, true);
		}
		await first.create(project);
		await first.close("CLOSED");
		await first.delete("DELETED");
		await first.closeAll();

		const second = run();
		await second.refresh();
		const before = second.list().find(s => s.id === "A")!.modifiedAt;
		await second.reopenSessions();
		expect(hosted(second)).toEqual(["A", "B"]);
		expect(second.list().find(s => s.id === "A")!.modifiedAt).toBe(before);
		expect(recorded()).toEqual(["A", "B"]);
	});

	test("are hosted again after a kill, which runs no shutdown", async () => {
		seed("A");
		await run().resume("A", true);
		const second = run();
		await second.reopenSessions();
		expect(hosted(second)).toEqual(["A"]);
	});

	test("wait for the previous omp to release its lease", async () => {
		await previousRun("A");
		held.add("A");
		let probes = 0;
		onProbe = () => {
			expect(specs).toEqual([]);
			if (++probes === 4) held.delete("A");
		};
		const second = run();
		await second.reopenSessions({ leasePollMs: 0 });
		expect(probes).toBe(4);
		expect(hosted(second)).toEqual(["A"]);
	});

	test("are left to another process that keeps the lease", async () => {
		await previousRun("A");
		held.add("A");
		const second = run();
		await second.reopenSessions({ leaseWaitMs: 0 });
		expect(specs).toEqual([]);
		expect(recorded()).toEqual([]);
	});

	test("start one omp when a client resumes the session while it is being reopened", async () => {
		await previousRun("A");
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		onStart = started.resolve;
		const second = run(gate.promise);
		const reopening = second.reopenSessions();
		await started.promise;
		held.add("A"); // by the omp that is starting
		const resumed = second.resume("A", false);
		gate.resolve();
		await reopening;
		expect((await resumed).id).toBe("A");
		expect(specs).toHaveLength(1);
	});

	test("that fail to start are tried again by the next run", async () => {
		await previousRun("A");
		failing = true;
		const second = run();
		await second.reopenSessions();
		expect(hosted(second)).toEqual([]);
		await second.closeAll();
		failing = false;
		const third = run();
		await third.reopenSessions();
		expect(hosted(third)).toEqual(["A"]);
	});

	test("are not recorded while an environment switch works on them", async () => {
		seed("A");
		const manager = run();
		await manager.resume("A", true);
		manager.reserve("op", ["A"]);
		expect(recorded()).toEqual([]);
		manager.release("op");
		expect(recorded()).toEqual(["A"]);
	});

	describe("with a run in progress", () => {
		const RUNNING = { type: "agent_start" } as AgentSessionEvent;
		const ENDED = { type: "agent_end", messages: [] } as unknown as AgentSessionEvent;

		class ResumableSource extends FakeSource {
			resumes = 0;
			failure: Error | undefined;
			async resume(): Promise<void> {
				this.resumes++;
				if (this.failure) throw this.failure;
				this.start();
			}
			start(): void {
				this.state.isStreaming = true;
				this.emit(RUNNING);
			}
			end(): void {
				this.state.isStreaming = false;
				this.emit(ENDED);
			}
			/** Like omp told to stop: the run ends before the process does. */
			override async stop(): Promise<void> {
				if (this.state.isStreaming) this.end();
				await super.stop();
			}
		}

		/** A daemon run with session A; its source, once hosted. */
		function runA(prepare: (source: ResumableSource) => void = () => {}) {
			const started: ResumableSource[] = [];
			const manager = new SessionManager({
				ompPath: "unused",
				sessionDir,
				resolveCwd: async cwd => cwd,
				open: new OpenSessions(file),
				probeLeases: async () => ({ held: new Set(), unknown: new Set() }),
				createSource: async spec => {
					const source = new ResumableSource([], "A");
					source.state.sessionFile = spec.resume;
					prepare(source);
					started.push(source);
					return source;
				},
			});
			managers.push(manager);
			return { manager, source: () => started[0]! };
		}
		const record = () => new OpenSessions(file).list()[0];

		test.each(["shutdown", "kill"])("continue it after a %s", async how => {
			seed("A");
			const first = runA();
			await first.manager.resume("A", true);
			first.source().start();
			if (how === "shutdown") await first.manager.closeAll();
			const second = runA();
			await second.manager.reopenSessions();
			expect(second.source().resumes).toBe(1);
			expect(second.manager.get("A").info.phase).toBe("working");
		});

		test("do not continue one that had ended", async () => {
			seed("A");
			const first = runA();
			await first.manager.resume("A", true);
			first.source().start();
			first.source().end();
			const second = runA();
			await second.manager.reopenSessions();
			expect(second.source().resumes).toBe(0);
		});

		test("do not interrupt a run omp started by itself", async () => {
			seed("A");
			const first = runA();
			await first.manager.resume("A", true);
			first.source().start();
			const second = runA(source => (source.state.isStreaming = true));
			await second.manager.reopenSessions();
			expect(second.source().resumes).toBe(0);
		});

		test("stop continuing one that was cut off again at once, but not one that had gone on for a while", async () => {
			seed("A");
			const first = runA();
			await first.manager.resume("A", true);
			first.source().start();
			await runA().manager.reopenSessions();
			const { continuedAt, ...rest } = record()!;
			expect(rest).toMatchObject({ id: "A", running: true });

			const third = runA();
			await third.manager.reopenSessions();
			expect(third.source().resumes).toBe(0);
			expect(record()!.running).toBeUndefined();
			expect(third.manager.get("A").info.phase).toBe("idle");

			new OpenSessions(file).set({ ...rest, continuedAt: continuedAt! - 60_000 });
			const fourth = runA();
			await fourth.manager.reopenSessions();
			expect(fourth.source().resumes).toBe(1);
		});

		test("continue one the user started after a continued run had ended", async () => {
			seed("A");
			const first = runA();
			await first.manager.resume("A", true);
			first.source().start();
			const second = runA();
			await second.manager.reopenSessions();
			second.source().end();
			second.source().start();
			const third = runA();
			await third.manager.reopenSessions();
			expect(third.source().resumes).toBe(1);
		});

		describe("keep the time worked", () => {
			const MIN = 60_000;
			afterEach(() => setSystemTime());

			const status = (manager: SessionManager) => {
				const { result } = manager.get("A").subscribe(() => {}, 0, undefined);
				if (result.kind !== "snapshot") throw new Error("expected a snapshot");
				return result.snapshot.status!;
			};
			/** The status once the refresh after a run's start or end published that a run is going (or not). */
			const statusOnce = (manager: SessionManager, running: boolean) => {
				const reached = Promise.withResolvers<SessionStatus>();
				const check = () => {
					const now = status(manager);
					if ((now.activeSince !== undefined) === running) reached.resolve(now);
				};
				manager.get("A").subscribe(check, 0, undefined);
				check();
				return reached.promise;
			};

			/** A 1 min run, then one cut off after 5 min by `how`; the next daemon starts an hour later. */
			async function cutOff(how: string) {
				seed("A");
				const first = runA();
				await first.manager.resume("A", true);
				setSystemTime(T0 + 10 * MIN);
				first.source().start();
				setSystemTime(T0 + 11 * MIN);
				first.source().end();
				setSystemTime(T0 + 20 * MIN);
				first.source().start();
				setSystemTime(T0 + 25 * MIN);
				writeSessionFile(sessionDir, {
					id: "A",
					created: new Date(T0).toISOString(),
					cwd: project,
					entries: turns("A", ["question", "answer"], T0 + 24 * MIN),
					mtime: new Date(T0 + 25 * MIN),
				});
				if (how === "shutdown") await first.manager.closeAll();
				setSystemTime(T0 + 85 * MIN);
			}

			test.each(["shutdown", "kill"])("of a run continued after a %s, without the downtime", async how => {
				await cutOff(how);
				const second = runA();
				await second.manager.reopenSessions();
				const running = await statusOnce(second.manager, true);
				expect(running.activeMs).toBe(MIN);
				expect(Math.round((T0 + 85 * MIN - running.activeSince!) / MIN)).toBe(5);

				// Killed again before anything was written: the earlier part stays.
				setSystemTime(T0 + 145 * MIN);
				const third = runA();
				await third.manager.reopenSessions();
				await statusOnce(third.manager, true);
				setSystemTime(T0 + 147 * MIN);
				third.source().end();
				const ended = await statusOnce(third.manager, false);
				expect(Math.round(ended.lastRunMs! / MIN)).toBe(7);
				expect(Math.round(ended.activeMs! / MIN)).toBe(8);
				expect(ended.activeSince).toBeUndefined();
			});

			test("of an idle session, and of a run that could not be continued", async () => {
				await cutOff("shutdown");
				const second = runA(source => (source.failure = new Error("no credentials")));
				await second.manager.reopenSessions();
				expect(status(second.manager)).toMatchObject({ activeMs: 6 * MIN, lastRunMs: 5 * MIN });
				await second.manager.closeAll();
				const third = runA();
				await third.manager.reopenSessions();
				expect(status(third.manager)).toMatchObject({ activeMs: 6 * MIN, lastRunMs: 5 * MIN });
				// A new run does not count the earlier one as its own.
				third.source().start();
				await statusOnce(third.manager, true);
				setSystemTime(T0 + 86 * MIN);
				third.source().end();
				expect(await statusOnce(third.manager, false)).toMatchObject({ activeMs: 7 * MIN, lastRunMs: MIN });
			});
		});

		test("say so in the session when it cannot be continued", async () => {
			seed("A");
			const first = runA();
			await first.manager.resume("A", true);
			first.source().start();
			const second = runA(source => (source.failure = new Error("no credentials")));
			await second.manager.reopenSessions();
			const { result } = second.manager.get("A").subscribe(() => {}, 0, undefined);
			expect(JSON.stringify(result)).toContain("could not be continued: no credentials");
		});
	});

	test("of Antigravity keep the approval policy they were switched to", async () => {
		class AgySource extends FakeSource {
			readonly backend = "antigravity";
			mode: PermissionMode = "auto";
			getModeState() {
				return { permissionMode: this.mode };
			}
			async setPermissionMode(mode: PermissionMode): Promise<void> {
				this.mode = mode;
			}
		}
		const conversation = {
			id: "AGY",
			backend: "antigravity" as const,
			path: "",
			memberIds: ["AGY"],
			memberPaths: [""],
			files: 1,
			cwd: project,
			createdAt: T0,
			modifiedAt: T0,
			messageCount: 1,
			searchText: "",
		};
		const start = (): SessionManager => {
			const manager = new SessionManager({
				ompPath: "unused",
				sessionDir,
				resolveCwd: async cwd => cwd,
				open: new OpenSessions(file),
				probeLeases: async () => ({ held: new Set(), unknown: new Set() }),
				antigravity: { scan: () => [conversation] },
				createSource: async spec => {
					specs.push(spec);
					return new AgySource([], "AGY");
				},
			});
			managers.push(manager);
			return manager;
		};
		const session = await start().resume("AGY", true);
		await session.setPermissionMode("ask");
		const second = start();
		await second.reopenSessions();
		expect(hosted(second)).toEqual(["AGY"]);
		expect(specs.at(-1)).toMatchObject({ backend: "antigravity", resume: "AGY", permissionMode: "ask" });
	});

	test("are not reopened from a damaged record, which does not stop the daemon", () => {
		mkdirSync(join(root, "state"));
		writeFileSync(file, "nonsense");
		expect(new OpenSessions(file).list()).toEqual([]);
	});
});
