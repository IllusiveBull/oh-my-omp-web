import "./dom-shim";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import type {
	Ack,
	GatewaySessionInfo,
	MachineSummary,
	ModelRolesWire,
	ReplicaInfo,
	SessionBackend,
	SessionStatus,
	SlashCommandWire,
} from "@omp-web/protocol";
import { SessionView } from "../src/components/session-view";
import type { DraftAttachments } from "../src/lib/draft-attachments";
import type { Selection } from "../src/lib/environment";
import { toasts } from "../src/lib/toasts";
import { type ClientRequest, DaemonClient } from "../src/store/daemon-client";
import { type FakeDom, installFakeDom, type Mounted } from "./fake-dom";
import { emptySnapshot, gatewaySession, machineSummary, project, userEntry, worktree } from "./fixtures";

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());

const ask = {
	id: "q1",
	method: "confirm",
	title: "Deploy?",
	message: "Really deploy?",
} as const;

interface Scene {
	machine?: MachineSummary;
	info?: GatewaySessionInfo;
	/** Snapshot the store holds before the view mounts (the copy or the machine's own). */
	snapshot?: boolean;
	replica?: ReplicaInfo;
	waiting?: boolean;
}

async function open(scene: Scene): Promise<{ view: Mounted; client: DaemonClient }> {
	const client = new DaemonClient("ws://x/ws"); // never connected: the store is driven directly
	const store = client.store("m1", "a");
	if (scene.snapshot) {
		store.applySnapshot(5, "e", emptySnapshot({ entries: [userEntry("e1", "hello there")], uiRequests: [ask] }));
	}
	if (scene.waiting) store.setWaiting("machine offline");
	if (scene.replica) store.setReplica(scene.replica);
	const machine = scene.machine ?? machineSummary({ id: "m1", name: "Laptop", online: false });
	const view = await dom.mount(
		<SessionView
			client={client}
			machine="m1"
			machineInfo={machine}
			sessionId="a"
			info={scene.info ?? gatewaySession({ id: "a" })}
			onOpen={() => {}}
			onShowList={() => {}}
			dockSlot={null}
			toolbar={() => null}
			machineSessions={[]}
			onRelocate={() => {}}
			handoffs={[]}
			onSwitch={() => {}}
			onOpenHandoff={() => {}}
			onNewSession={async () => null}
			onShowDock={() => {}}
			onOpenAccounts={() => {}}
		/>,
	);
	return { view, client };
}

const text = (view: Mounted, selector: string): string => view.query(selector)?.textContent ?? "";

describe("SessionView of an offline machine", () => {
	const complete: ReplicaInfo = {
		state: "complete",
		asOf: Date.now() - 3 * 3_600_000,
		syncedAt: Date.now() - 600_000,
	};

	test("served from a copy it says so, with when it was synced and when the session last changed, and stays read-only", async () => {
		const { view } = await open({
			snapshot: true,
			waiting: true,
			replica: complete,
			info: gatewaySession({ id: "a", access: "free", replica: complete }),
		});
		const banner = view.query(".banner--replica");
		expect(banner?.getAttribute("data-state")).toBe("complete");
		expect(banner?.textContent).toContain("replica of Laptop (offline)");
		expect(banner?.textContent).toContain("last synced");
		expect(banner?.textContent).toContain("minutes ago");
		expect(banner?.textContent).toContain("The session last changed on Laptop");
		expect(banner?.textContent).toContain("3 hours ago");
		expect(banner?.textContent).not.toContain("newer data");
		expect(view.query(".banner--offline")).toBeNull();
		expect(view.query(".takeover")).toBeNull();
		expect(view.query(".composer")).toBeNull();
		expect(view.query(".uireq")).toBeNull();
		await view.unmount();
	});

	test("a partial copy says that the machine had newer data", async () => {
		const partial: ReplicaInfo = { ...complete, state: "partial" };
		const { view } = await open({
			snapshot: true,
			waiting: true,
			replica: partial,
			info: gatewaySession({ id: "a", replica: partial }),
		});
		expect(view.query(".banner--replica")?.getAttribute("data-state")).toBe("partial");
		expect(text(view, ".banner--replica")).toContain("newer data");
		await view.unmount();
	});

	test("while the announced copy is still on its way there is neither the offline banner nor a claim that it is unavailable", async () => {
		const { view } = await open({ waiting: true, info: gatewaySession({ id: "a", replica: complete }) });
		expect(view.query(".banner--replica")).toBeNull();
		expect(view.query(".banner--offline")).toBeNull();
		expect(text(view, ".session-offline-empty")).toContain("Loading the gateway's copy");
		await view.unmount();
	});

	test("without a copy the offline banner stays, and nothing can be sent", async () => {
		const { view } = await open({ waiting: true });
		expect(view.query(".banner--replica")).toBeNull();
		expect(text(view, ".banner--offline")).toContain("Machine Laptop is offline.");
		expect(text(view, ".session-offline-empty")).toContain("Transcript unavailable while Laptop is offline");
		expect(view.query(".composer")).toBeNull();
		await view.unmount();
	});

	test("an offline session without a copy that has a transcript keeps showing it under the offline banner", async () => {
		const { view } = await open({ snapshot: true, waiting: true });
		expect(text(view, ".banner--offline")).toContain("Showing the last transcript received");
		expect(view.query(".banner--replica")).toBeNull();
		await view.unmount();
	});
});

describe("SessionView of an online machine", () => {
	const online = machineSummary({ id: "m1", name: "Laptop" });

	test("Output only leaves the messages' text, in committed rows, the stream and running tools, and toggles back", async () => {
		const { view, client } = await open({ machine: online, info: gatewaySession({ id: "a", access: "hosted" }) });
		const assistant = (content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}) => ({
			role: "assistant" as const,
			model: "m",
			content,
			timestamp: 1,
			stopReason: "stop" as const,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
			...extra,
		});
		const entry = (id: string, message: AssistantMessage): SessionEntry => ({
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message,
		});
		const call = (id: string) => ({ type: "toolCall" as const, id, name: "bash", arguments: { command: "ls" } });
		await view.act(() => {
			client.store("m1", "a").applySnapshot(
				5,
				"e",
				emptySnapshot({
					entries: [
						userEntry("u", "the question"),
						entry("a1", assistant([{ type: "thinking", thinking: "secret plan" }, call("t1")])),
						entry(
							"a2",
							assistant([
								{ type: "thinking", thinking: "more plan" },
								{ type: "text", text: "the answer" },
								call("t2"),
							]),
						),
						entry("a3", assistant([], { stopReason: "error", errorMessage: "quota exceeded" })),
						{
							type: "custom_message",
							id: "c",
							parentId: null,
							timestamp: "2026-01-01T00:00:00.000Z",
							customType: "note",
							content: "a notice",
							display: true,
						},
					],
					stream: assistant([
						{ type: "thinking", thinking: "live plan" },
						{ type: "text", text: "live answer" },
						call("t3"),
					]),
					activeTools: [{ toolCallId: "t4", toolName: "bash", args: { command: "ls" }, startedAt: 1 }],
					working: true,
				}),
			);
		});
		const rows = (): number => view.queryAll(".tr-row").length;
		const toggle = '[data-testid="output-only"]';
		const before = rows();
		expect(view.queryAll(".tr-think").length).toBeGreaterThan(0);
		expect(view.queryAll(".tv-card").length).toBeGreaterThan(0);

		await view.click(toggle);
		expect(view.query(toggle)?.getAttribute("aria-pressed")).toBe("true");
		expect(view.queryAll(".tr-think")).toHaveLength(0);
		expect(view.queryAll(".tv-card")).toHaveLength(0);
		expect(view.queryAll(".tr-row--custom")).toHaveLength(0);
		expect(text(view, ".tr-root")).toContain("quota exceeded");
		// The question, the answer, the failure and the stream: the tool-only reply leaves no empty row.
		expect(rows()).toBe(4);

		await view.click(toggle);
		expect(view.query(toggle)?.getAttribute("aria-pressed")).toBe("false");
		expect(rows()).toBe(before);
		await view.unmount();
	});

	test("a hosted session has the composer or the ui-request dialog, and no replica banner", async () => {
		const { view } = await open({
			machine: online,
			snapshot: true,
			info: gatewaySession({ id: "a", access: "hosted" }),
		});
		expect(view.query(".banner--replica")).toBeNull();
		expect(view.query(".banner--offline")).toBeNull();
		expect(view.query(".uireq")).not.toBeNull(); // the pending question replaces the composer
		await view.unmount();
	});

	test("a free session offers the takeover", async () => {
		const { view } = await open({
			machine: online,
			snapshot: true,
			info: gatewaySession({ id: "a", access: "free" }),
		});
		expect(view.query(".takeover")).not.toBeNull();
		await view.unmount();
	});

	test("a stale copy marker never shows the banner once the machine is online", async () => {
		const copy: ReplicaInfo = { state: "complete", asOf: 1, syncedAt: 2 };
		const { view } = await open({
			machine: online,
			snapshot: true,
			replica: copy,
			info: gatewaySession({ id: "a", access: "hosted" }),
		});
		expect(view.query(".banner--replica")).toBeNull();
		await view.unmount();
	});
});

test("composer text survives leaving the view, stays session-local, and clears only after a successful send", async () => {
	class DraftClient extends DaemonClient {
		accept = false;
		override request(_machine: string, request: ClientRequest): Promise<Ack> {
			return Promise.resolve(
				request.t === "prompt" && this.accept
					? { t: "ack", reqId: "", ok: true, data: undefined }
					: { t: "ack", reqId: "", ok: false, error: "refused" },
			);
		}
	}
	const client = new DraftClient("ws://x/ws");
	const session = (machine: string, id: string) => (
		<SessionView
			key={`${machine}/${id}`}
			client={client}
			machine={machine}
			machineInfo={machineSummary({ id: machine })}
			sessionId={id}
			info={gatewaySession({ id, access: "hosted" })}
			onOpen={() => {}}
			onShowList={() => {}}
			dockSlot={null}
			toolbar={() => null}
			machineSessions={[]}
			onRelocate={() => {}}
			handoffs={[]}
			onSwitch={() => {}}
			onOpenHandoff={() => {}}
			onNewSession={async () => null}
			onShowDock={() => {}}
			onOpenAccounts={() => {}}
		/>
	);
	for (const [machine, id] of [
		["m1", "a"],
		["m1", "b"],
		["m2", "a"],
	] as const) {
		client.store(machine, id).applySnapshot(1, "e", emptySnapshot());
	}
	const view = await dom.mount(session("m1", "a"));
	const input = "textarea[name=message]";
	await view.type(input, "未发送的文字\nsecond line");
	expect(client.store("m1", "a").getSnapshot().draft).toBe("未发送的文字\nsecond line");
	await view.rerender(null);
	client.store("m1", "a").applySnapshot(2, "e", emptySnapshot());
	await view.rerender(session("m1", "b"));
	expect(view.query(input)?.value).toBe("");
	await view.type(input, "another session");
	await view.rerender(session("m2", "a"));
	expect(view.query(input)?.value).toBe("");
	await view.rerender(session("m1", "a"));
	expect(view.query(input)?.value).toBe("未发送的文字\nsecond line");
	await view.click(".composer .btn--primary");
	await view.rerender(null);
	await view.rerender(session("m1", "a"));
	expect(view.query(input)?.value).toBe("未发送的文字\nsecond line");
	client.accept = true;
	await view.click(".composer .btn--primary");
	await view.rerender(null);
	await view.rerender(session("m1", "a"));
	expect(view.query(input)?.value).toBe("");
	await view.rerender(session("m1", "b"));
	expect(view.query(input)?.value).toBe("another session");
	await view.unmount();
});

test("a queued message goes back into the composer after what is typed there, unless it was already sent", async () => {
	class QueueClient extends DaemonClient {
		removed = true;
		override request(_machine: string, request: ClientRequest): Promise<Ack> {
			return Promise.resolve(
				request.t === "queue.remove"
					? { t: "ack", reqId: "", ok: true, data: { removed: this.removed } }
					: { t: "ack", reqId: "", ok: false, error: "not in this test" },
			);
		}
	}
	const client = new QueueClient("ws://x/ws");
	const store = client.store("m1", "a");
	const status = {
		cwd: "/w",
		todos: [],
		queue: { steering: ["sent", "fix it"], followUp: [], liveSteered: 1 },
	} as unknown as SessionStatus;
	store.applySnapshot(1, "e", emptySnapshot({ working: true, status }));
	store.setDraft("typed");
	const view = await dom.mount(
		<SessionView
			client={client}
			machine="m1"
			machineInfo={machineSummary({ id: "m1" })}
			sessionId="a"
			info={gatewaySession({ id: "a", access: "hosted" })}
			onOpen={() => {}}
			onShowList={() => {}}
			dockSlot={null}
			toolbar={() => null}
			machineSessions={[]}
			onRelocate={() => {}}
			handoffs={[]}
			onSwitch={() => {}}
			onOpenHandoff={() => {}}
			onNewSession={async () => null}
			onShowDock={() => {}}
			onOpenAccounts={() => {}}
		/>,
	);
	client.removed = false;
	await view.click(".queue-edit");
	expect(view.query("textarea[name=message]")?.value).toBe("typed");
	client.removed = true;
	await view.click(".queue-edit");
	expect(view.query("textarea[name=message]")?.value).toBe("typed\nfix it");
	await view.unmount();
});

describe("omp's terminal-only builtins run as omp-web's own actions", () => {
	const COMMAND_REQUESTS: Record<string, true> = {
		"session.fork": true,
		"session.btw": true,
		"session.close": true,
		follow_up: true,
		prompt: true,
	};
	class CommandClient extends DaemonClient {
		requests: ClientRequest[] = [];
		override request(_machine: string, request: ClientRequest): Promise<Ack> {
			if (!COMMAND_REQUESTS[request.t]) {
				return Promise.resolve({ t: "ack", reqId: "", ok: false, error: "not in this test" });
			}
			this.requests.push(request);
			return Promise.resolve({ t: "ack", reqId: "", ok: true, data: { sessionId: "copy" } });
		}
	}
	async function run(text: string, commands: SlashCommandWire[] = []) {
		const client = new CommandClient("ws://x/ws");
		client.store("m1", "a").applySnapshot(1, "e", emptySnapshot({ commands }));
		const calls: string[] = [];
		const view = await dom.mount(
			<SessionView
				client={client}
				machine="m1"
				machineInfo={machineSummary({ id: "m1" })}
				sessionId="a"
				info={gatewaySession({ id: "a", access: "hosted" })}
				onOpen={id => calls.push(`open ${id}`)}
				onShowList={() => calls.push("list")}
				dockSlot={null}
				toolbar={() => null}
				machineSessions={[]}
				onRelocate={() => {}}
				handoffs={[]}
				onSwitch={() => {}}
				onOpenHandoff={() => {}}
				onNewSession={async () => {
					calls.push("new");
					return null;
				}}
				onShowDock={tab => calls.push(`dock ${tab}`)}
				onOpenAccounts={() => {}}
			/>,
		);
		await view.type("textarea[name=message]", text);
		await view.click(".composer .btn--primary");
		const draft = view.query("textarea[name=message]")?.value;
		await view.unmount();
		return { sent: client.requests, calls, draft };
	}

	test("/new requests a session in the current chat without prompting omp", async () => {
		expect(await run("/new")).toEqual({ sent: [], calls: ["new"], draft: "" });
	});

	test("/fork forks through the daemon and opens the copy", async () => {
		const { sent, calls } = await run("/fork");
		expect(sent).toEqual([{ t: "session.fork", sessionId: "a" }]);
		expect(calls).toEqual(["open copy"]);
	});

	test("/btw asks the side question and opens the BTW tab", async () => {
		const { sent, calls } = await run("/btw why is CI red?");
		expect(sent).toEqual([{ t: "session.btw", sessionId: "a", question: "why is CI red?" }]);
		expect(calls).toEqual(["dock btw"]);
	});

	test("/queue sends its message as a follow-up; /exit closes the session and leaves it", async () => {
		expect((await run("/queue then run the tests")).sent).toEqual([
			{ t: "follow_up", sessionId: "a", message: "then run the tests" },
		]);
		const exit = await run("/quit");
		expect(exit.sent).toEqual([{ t: "session.close", sessionId: "a" }]);
		expect(exit.calls).toEqual(["list"]);
	});

	test("a session command of the same name goes to omp", async () => {
		const { sent, calls } = await run("/new", [{ name: "new", source: "extension" }]);
		expect(sent).toEqual([{ t: "prompt", sessionId: "a", message: "/new" }]);
		expect(calls).toEqual([]);
	});
});

describe("SessionView of a fresh session moving to another project or worktree", () => {
	const app = project("/p/app", [worktree("/p/app", { main: true }), worktree("/wt/x", { branch: "x" })]);
	const solo = project("/p/solo");
	const online = machineSummary({ id: "m1", name: "Laptop", home: "/p", projects: [app, solo] });
	const hosted = gatewaySession({
		id: "a",
		access: "hosted",
		cwd: "/p/app",
		projectRoot: "/p/app",
		worktreeRoot: "/p/app",
	});
	const status = (overrides: Partial<SessionStatus> = {}): SessionStatus => ({
		sessionId: "a",
		cwd: "/p/app",
		model: "anthropic/claude-sonnet-4-5",
		thinkingLevel: "high",
		isStreaming: false,
		isCompacting: false,
		queue: { steering: [], followUp: [], liveSteered: 0 },
		todos: [],
		...overrides,
	});

	class RecordingClient extends DaemonClient {
		requests: ClientRequest[] = [];
		machines: string[] = [];
		/** Answers to session.create; everything the view asks on its own (theme, roles, ...) is refused. */
		created: Ack = { t: "ack", reqId: "", ok: true, data: { sessionId: "new1" } };
		/** When set, session.create waits for the test to release it. */
		hold: Promise<void> | null = null;
		override request(_machine: string, request: ClientRequest): Promise<Ack> {
			if (request.t === "session.create") {
				this.machines.push(_machine);
				this.requests.push(request);
				return (this.hold ?? Promise.resolve()).then(() => this.created);
			}
			if (request.t === "session.close") {
				this.requests.push(request);
				this.machines.push(_machine);
				return Promise.resolve({ t: "ack", reqId: "", ok: true, data: undefined });
			}
			return Promise.resolve({ t: "ack", reqId: "", ok: false, error: "not in this test" });
		}
	}

	interface Relocation {
		id: string;
		target: Selection;
		draft: string;
		attachments: DraftAttachments;
		backend: SessionBackend;
	}
	async function mount(options: {
		entries?: boolean;
		status?: SessionStatus | null;
		info?: GatewaySessionInfo;
		working?: boolean;
	}): Promise<{
		view: Mounted;
		client: RecordingClient;
		moved: Relocation[];
	}> {
		const client = new RecordingClient("ws://x/ws");
		client.store("m1", "a").applySnapshot(
			5,
			"e",
			emptySnapshot({
				entries: options.entries ? [userEntry("e1", "hello there")] : [],
				status: options.status === undefined ? status() : options.status,
				working: options.working ?? false,
			}),
		);
		const moved: Relocation[] = [];
		const view = await dom.mount(
			<SessionView
				client={client}
				machine="m1"
				machineInfo={online}
				sessionId="a"
				info={options.info ?? hosted}
				onOpen={() => {}}
				onShowList={() => {}}
				dockSlot={null}
				toolbar={() => null}
				machineSessions={[]}
				onRelocate={next => moved.push(next)}
				handoffs={[]}
				onSwitch={() => {}}
				onOpenHandoff={() => {}}
				onNewSession={async () => null}
				onShowDock={() => {}}
				onOpenAccounts={() => {}}
			/>,
		);
		return { view, client, moved };
	}
	/** Picks the `/wt/x` worktree with its create held; resolves once the view shows the move starting. */
	async function holdWorktreeMove(view: Mounted, client: RecordingClient): Promise<() => void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		client.hold = promise;
		await view.click(".status-line .chip--button[title='Worktree and branch']");
		await view.click(".chip-option[data-worktree='/wt/x']");
		await view.until(() => view.query(".status-line .status-chip--switching") !== null);
		return resolve;
	}

	test("before its first message the status line holds the project and worktree chips instead of the path", async () => {
		const { view } = await mount({});
		expect(view.query(".status-line .chip--button[title=Project]")?.textContent).toContain("app");
		expect(view.query(".status-line .chip--button[title='Worktree and branch']")?.textContent).toContain("main");
		expect(view.query(".status-line .status-path")).toBeNull();
		expect(view.query(".status-line .status-git")).toBeNull();
		await view.unmount();
	});

	test("picking a worktree creates a session there with the model and thinking level, closes this one, and hands over the draft", async () => {
		const { view, client, moved } = await mount({});
		await view.type("textarea[name=message]", "start with the tests");
		await view.click(".status-line .chip--button[title='Worktree and branch']");
		await view.click(".chip-option[data-worktree='/wt/x']");
		await view.until(() => moved.length > 0);
		expect(client.requests).toEqual([
			{ t: "session.create", cwd: "/wt/x", model: "anthropic/claude-sonnet-4-5:high" },
			{ t: "session.close", sessionId: "a" },
		]);
		expect(moved).toEqual([
			{
				id: "new1",
				target: { machine: "m1", project: "/p/app", worktree: "/wt/x" },
				draft: "start with the tests",
				attachments: { images: [], pastes: [] },
				backend: "omp",
			},
		]);
		await view.unmount();
	});

	test("picking another project lands on its main worktree; without a thinking level only the model is carried", async () => {
		const { view, client, moved } = await mount({ status: status({ thinkingLevel: undefined }) });
		const { promise, resolve: release } = Promise.withResolvers<void>();
		client.hold = promise;
		await view.click(".status-line .chip--button[title=Project]");
		await view.click(".project-option[data-project='/p/solo']");
		await view.until(() => view.query(".status-line .status-chip--switching") !== null);
		const chip = view.query(".status-line .status-chip--switching")!;
		expect(chip.textContent).toBe("switching to solo…");
		expect(chip.hasAttribute("disabled")).toBe(true);
		expect(chip.getAttribute("aria-busy")).toBe("true");
		expect(view.query(".status-line .chip--button[title='Worktree and branch']")?.hasAttribute("disabled")).toBe(
			true,
		);
		release();
		await view.until(() => moved.length > 0);
		expect(client.requests[0]).toEqual({ t: "session.create", cwd: "/p/solo", model: "anthropic/claude-sonnet-4-5" });
		expect(moved[0]!.target).toEqual({ machine: "m1", project: "/p/solo", worktree: "/p/solo" });
		expect(moved[0]!.draft).toBe("");
		await view.unmount();
	});

	test("picking another worktree shows switching on the worktree chip while the new session starts", async () => {
		const { view, client, moved } = await mount({});
		const { promise, resolve: release } = Promise.withResolvers<void>();
		client.hold = promise;
		await view.click(".status-line .chip--button[title='Worktree and branch']");
		await view.click(".chip-option[data-worktree='/wt/x']");
		await view.until(() => view.query(".status-line .status-chip--switching") !== null);
		const chip = view.query(".status-line .status-chip--switching")!;
		expect(chip.textContent).toBe("switching to x…");
		expect(chip.hasAttribute("disabled")).toBe(true);
		expect(chip.getAttribute("aria-busy")).toBe("true");
		release();
		await view.until(() => moved.length > 0);
		await view.unmount();
	});

	test("a move carries the draft and attachments as they are when the new session is ready, not when it started", async () => {
		const { view, client, moved } = await mount({});
		await view.type("textarea[name=message]", "first words");
		const release = await holdWorktreeMove(view, client);
		const attachments: DraftAttachments = {
			images: [],
			pastes: [{ n: 1, marker: "[Paste #1, 3 chars]", expansion: "abc" }],
		};
		await view.act(() => client.store("m1", "a").setDraft("first words and more [Paste #1, 3 chars]", attachments));
		release();
		await view.until(() => moved.length > 0);
		expect(moved[0]!.draft).toBe("first words and more [Paste #1, 3 chars]");
		expect(moved[0]!.attachments).toEqual(attachments);
		await view.unmount();
	});

	test("sending from the composer while a move starts keeps this session and closes the new one", async () => {
		const { view, client, moved } = await mount({});
		const release = await holdWorktreeMove(view, client);
		await view.type("textarea[name=message]", "never mind, do it here");
		await view.click(".composer .btn--primary");
		expect(view.query(".status-line .status-chip--switching")).toBeNull();
		release();
		await view.until(() => client.requests.some(r => r.t === "session.close"));
		expect(client.requests.filter(r => r.t === "session.close")).toEqual([{ t: "session.close", sessionId: "new1" }]);
		await view.act(() => Bun.sleep(0));
		expect(moved).toEqual([]);
		await view.unmount();
	});

	test("a session that got a message while the move started stays, and the new one is closed", async () => {
		const { view, client, moved } = await mount({});
		const release = await holdWorktreeMove(view, client);
		await view.act(() =>
			client
				.store("m1", "a")
				.applySnapshot(
					6,
					"e",
					emptySnapshot({ entries: [userEntry("e1", "from the terminal")], status: status() }),
				),
		);
		release();
		await view.until(() => client.requests.some(r => r.t === "session.close"));
		expect(client.requests.filter(r => r.t === "session.close")).toEqual([{ t: "session.close", sessionId: "new1" }]);
		await view.act(() => Bun.sleep(0));
		expect(moved).toEqual([]);
		await view.unmount();
	});

	test("leaving the view while a move starts closes the new session and moves nowhere", async () => {
		const { view, client, moved } = await mount({});
		const release = await holdWorktreeMove(view, client);
		await view.unmount();
		release();
		for (let i = 0; i < 10 && client.requests.length < 2; i++) await Bun.sleep(0);
		expect(client.requests.slice(1)).toEqual([{ t: "session.close", sessionId: "new1" }]);
		expect(moved).toEqual([]);
	});

	test("choosing the worktree it is already in changes nothing", async () => {
		const { view, client, moved } = await mount({});
		await view.click(".status-line .chip--button[title='Worktree and branch']");
		await view.click(".chip-option[data-worktree='/p/app']");
		expect(client.requests).toEqual([]);
		expect(moved).toEqual([]);
		await view.unmount();
	});

	test("a refused create keeps this session, shows the error and does not close it", async () => {
		const { view, client, moved } = await mount({});
		client.created = { t: "ack", reqId: "", ok: false, error: "no such directory" };
		await view.click(".status-line .chip--button[title='Worktree and branch']");
		await view.click(".chip-option[data-worktree='/wt/x']");
		await view.until(() => toasts.getSnapshot().length > 0);
		expect(toasts.getSnapshot().at(-1)?.message).toBe("no such directory");
		expect(client.requests.map(r => r.t)).toEqual(["session.create"]);
		expect(moved).toEqual([]);
		await view.unmount();
	});

	test("once the session has a message, or while it works, or when it is not hosted, the path is shown and the chips are not", async () => {
		const withMessage = await mount({ entries: true });
		expect(withMessage.view.query(".status-line .status-path")?.textContent).toContain("~/app");
		expect(withMessage.view.query(".status-line .chip-menu")).toBeNull();
		await withMessage.view.unmount();

		const working = await mount({ working: true });
		expect(working.view.query(".status-line .chip-menu")).toBeNull();
		expect(working.view.query(".status-line .status-path")).not.toBeNull();
		await working.view.unmount();

		const free = await mount({ info: gatewaySession({ id: "a", access: "free", cwd: "/p/app" }) });
		expect(free.view.query(".status-line .chip--button[title=Project]")).toBeNull();
		await free.view.unmount();
	});
});

test("switching between hosted omp sessions renders the cached role menu immediately while refreshing in the background", async () => {
	const initialRoles: ModelRolesWire = {
		roles: [
			{ id: "default", name: "Default", color: "success", selector: "a/big:high" },
			{ id: "smol", name: "Fast", color: "warning", selector: "a/small" },
			{ id: "slow", name: "Thinking", color: "accent", selector: "a/slow" },
		],
		cycle: ["smol", "default", "slow"],
	};
	const updatedRoles: ModelRolesWire = {
		...initialRoles,
		roles: [
			{ id: "default", name: "Default", color: "success", selector: "a/big:high" },
			{ id: "smol", name: "Fast", color: "warning", selector: "a/small" },
			{ id: "slow", name: "Thinking", color: "accent", selector: "a/other" },
		],
	};
	const holdB = Promise.withResolvers<Ack>();
	class RolesSwitchClient extends DaemonClient {
		override request(_machine: string, request: ClientRequest): Promise<Ack> {
			if (request.t === "session.roles") {
				if (request.sessionId === "a")
					return Promise.resolve({
						t: "ack",
						reqId: "",
						ok: true,
						data: { ...initialRoles, quickSelectors: { default: "a/preset:high" } },
					});
				if (request.sessionId === "b") return holdB.promise;
			}
			return Promise.resolve({ t: "ack", reqId: "", ok: false, error: "not in this test" });
		}
	}
	const client = new RolesSwitchClient("ws://x/ws");
	const makeStatus = (id: string, model: string, thinkingLevel?: string): SessionStatus => ({
		sessionId: id,
		cwd: "/p/app",
		model,
		thinkingLevel,
		isStreaming: false,
		isCompacting: false,
		queue: { steering: [], followUp: [], liveSteered: 0 },
		todos: [],
	});
	client.store("m1", "a").applySnapshot(
		1,
		"e",
		emptySnapshot({
			entries: [userEntry("e1", "hi")],
			status: makeStatus("a", "a/preset", "high"),
			commands: [{ name: "effort", source: "builtin", subcommands: [{ name: "high" }] }],
		}),
	);
	client.store("m1", "b").applySnapshot(
		1,
		"e",
		emptySnapshot({
			entries: [userEntry("e2", "hello")],
			status: makeStatus("b", "a/small"),
			commands: [{ name: "effort", source: "builtin", subcommands: [{ name: "high" }] }],
		}),
	);
	const render = (id: string) => (
		<SessionView
			key={`m1/${id}`}
			client={client}
			machine="m1"
			machineInfo={machineSummary({ id: "m1" })}
			sessionId={id}
			info={gatewaySession({ id, access: "hosted", cwd: "/p/app" })}
			onOpen={() => {}}
			onShowList={() => {}}
			dockSlot={null}
			toolbar={() => null}
			machineSessions={[]}
			onRelocate={() => {}}
			handoffs={[]}
			onSwitch={() => {}}
			onOpenHandoff={() => {}}
			onNewSession={async () => null}
			onShowDock={() => {}}
			onOpenAccounts={() => {}}
		/>
	);

	const view = await dom.mount(render("a"));
	await view.until(() => view.query(".status-line .chip--button[title='Switch model role']") !== null);
	expect(view.query(".status-line .chip--button[title='Switch model role']")?.textContent).toBe("default");

	await view.click(".status-line .chip--button[title='Switch model role']");
	expect(view.queryAll(".status-role").map(el => el.textContent)).toEqual([
		"smol not set",
		"default a/preset:high",
		"slow not set",
	]);
	// B can reuse the base roles while its request is held, never A's session preset.
	await view.rerender(render("b"));
	const roleChip = view.query(".status-line .chip--button[title='Switch model role']");
	expect(roleChip?.textContent).toBe("smol");

	// When the background refresh finishes, the updated role list is applied.
	holdB.resolve({ t: "ack", reqId: "", ok: true, data: updatedRoles });
	await view.click(".status-line .chip--button[title='Switch model role']");
	await view.until(() => view.queryAll(".status-role").some(el => el.textContent?.includes("a/other")));
	await view.unmount();
});

describe("SessionView when a session is unavailable (lost)", () => {
	test("shows a Retry button on an online session, disables it while retrying, and recovers when subscribed", async () => {
		const retried: [string, string][] = [];
		class RetryClient extends DaemonClient {
			override retry(machine: string, id: string): void {
				retried.push([machine, id]);
				this.store(machine, id).setRetrying(true);
			}
		}
		const client = new RetryClient("ws://x/ws");
		const store = client.store("m1", "a");
		store.markLost("request timed out");
		const view = await dom.mount(
			<SessionView
				client={client}
				machine="m1"
				machineInfo={machineSummary({ id: "m1", online: true })}
				sessionId="a"
				info={gatewaySession({ id: "a", access: "hosted" })}
				onOpen={() => {}}
				onShowList={() => {}}
				dockSlot={null}
				toolbar={() => null}
				machineSessions={[]}
				onRelocate={() => {}}
				handoffs={[]}
				onSwitch={() => {}}
				onOpenHandoff={() => {}}
				onNewSession={async () => null}
				onShowDock={() => {}}
				onOpenAccounts={() => {}}
			/>,
		);

		const banner = view.query(".banner--err");
		expect(banner?.textContent).toContain("Session unavailable: request timed out");
		const retryBtn = banner?.querySelector("button");
		expect(retryBtn?.textContent).toBe("Retry");
		expect(retryBtn?.hasAttribute("disabled")).toBe(false);
		expect(view.query(".tr-empty")).toBeNull(); // do not claim "no activity yet" while unavailable
		expect(view.query(".composer textarea")?.hasAttribute("disabled")).toBe(true);

		await view.click(".banner--err button");
		expect(retried).toEqual([["m1", "a"]]);
		expect(view.query(".banner--err button")?.textContent).toBe("Retrying…");
		expect(view.query(".banner--err button")?.hasAttribute("disabled")).toBe(true);

		await view.act(() => {
			store.applySnapshot(1, "e", emptySnapshot({ entries: [userEntry("e1", "back online")] }));
		});
		expect(view.query(".banner--err")).toBeNull();
		expect(view.query(".composer textarea")?.hasAttribute("disabled")).toBe(false);
		await view.unmount();
	});

	test("offers Retry for an offline machine only when the gateway holds a copy", async () => {
		const copy: ReplicaInfo = { state: "complete", asOf: Date.now() - 60_000, syncedAt: Date.now() - 10_000 };
		const withCopy = await open({
			machine: machineSummary({ id: "m1", online: false }),
			info: gatewaySession({ id: "a", replica: copy }),
		});
		await withCopy.view.act(() => {
			withCopy.client.store("m1", "a").markLost("request timed out");
		});
		expect(withCopy.view.query(".banner--err button")?.textContent).toBe("Retry");
		await withCopy.view.unmount();

		const withoutCopy = await open({
			machine: machineSummary({ id: "m1", online: false }),
			info: gatewaySession({ id: "a" }),
		});
		await withoutCopy.view.act(() => {
			withoutCopy.client.store("m1", "a").markLost("request timed out");
		});
		expect(withoutCopy.view.query(".banner--err button")).toBeNull();
		await withoutCopy.view.unmount();
	});
});
