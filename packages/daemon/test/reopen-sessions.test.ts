import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PermissionMode } from "@omp-web/protocol";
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
