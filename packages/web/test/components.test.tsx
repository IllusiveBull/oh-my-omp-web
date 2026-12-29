import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
	Ack,
	GatewaySessionInfo,
	MachineSummary,
	QueueWire,
	TodoPhaseWire,
	UiResponseBody,
} from "@omp-web/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { AttentionBar } from "../src/components/attention-bar";
import { Banners } from "../src/components/banners";
import { ExtensionWidgets } from "../src/components/extension-widgets";
import { ImageViewer } from "../src/components/image-viewer";
import { QueueList } from "../src/components/queue-list";
import { ReplicaBanner } from "../src/components/replica-banner";
import { SessionList, type NewSessionCommand } from "../src/components/session-list";
import { TodoPanel } from "../src/components/todo-panel";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { type FormDraft, FormRecord } from "../src/components/form-request";
import { UiRequestDialog } from "../src/components/ui-request";
import type { Selection } from "../src/lib/environment";
import type { SessionRef } from "../src/lib/route";
import { type ClientRequest, DaemonClient } from "../src/store/daemon-client";
import { type FakeDom, installFakeDom, type Mounted, makeEvent } from "./fake-dom";
import { gatewaySession, machineSummary, project, worktree } from "./fixtures";

const noop = (): void => {};
const noAccounts = { open: false, attention: "off" as const, onToggle: noop };
const count = (html: string, needle: string): number => html.split(needle).length - 1;

describe("QueueList", () => {
	const queue: QueueWire = { steering: ["sent one", "pending", "pending"], followUp: ["later"], liveSteered: 1 };

	test("only entries that were not sent yet can be removed", () => {
		const html = renderToStaticMarkup(<QueueList queue={queue} onRemove={async () => ({ ok: true })} />);
		expect(count(html, ' queue-x"')).toBe(3); // two pending steering entries and the follow-up
		expect(html).toContain("steering (sent)");
		expect(html).toContain("follow-up");
	});

	test("is display-only without a remove handler and empty queues render nothing", () => {
		expect(renderToStaticMarkup(<QueueList queue={queue} />)).not.toContain("Remove from queue");
		expect(renderToStaticMarkup(<QueueList queue={{ steering: [], followUp: [], liveSteered: 0 }} />)).toBe("");
	});
});

describe("TodoPanel", () => {
	const todos: TodoPhaseWire[] = [
		{
			name: "Build",
			tasks: [
				{ content: "design", status: "completed" },
				{ content: "code", status: "in_progress" },
				{ content: "ship", status: "pending" },
				{ content: "old idea", status: "abandoned" },
			],
		},
	];

	test("shows completed/total in the header and an icon per status", () => {
		const html = renderToStaticMarkup(<TodoPanel todos={todos} />);
		expect(html).toContain("1/4");
		for (const status of ["completed", "in_progress", "pending", "abandoned"])
			expect(html).toContain(`aria-label="${status}"`);
		expect(html).toContain("Build");
	});

	test("is hidden without tasks", () => {
		expect(renderToStaticMarkup(<TodoPanel todos={[]} />)).toBe("");
		expect(renderToStaticMarkup(<TodoPanel todos={[{ name: "Empty", tasks: [] }]} />)).toBe("");
	});
});

describe("ExtensionWidgets", () => {
	test("renders only the requested placement, without ANSI styling", () => {
		const widgets = new Map([
			["a", { lines: ["\x1b[32mgreen\x1b[0m", "line2"], placement: "aboveEditor" as const }],
			["b", { lines: ["below"], placement: "belowEditor" as const }],
		]);
		const html = renderToStaticMarkup(<ExtensionWidgets widgets={widgets} placement="aboveEditor" />);
		expect(html).toContain("green\nline2");
		expect(html).not.toContain("\x1b");
		expect(html).not.toContain("below");
	});
});

describe("AttentionBar", () => {
	test("an http(s) url gets an Open link that opens a new tab safely", () => {
		const html = renderToStaticMarkup(
			<AttentionBar
				items={[{ id: 1, kind: "open_url", url: "https://example.com/login", instructions: "Sign in" }]}
				onUseText={noop}
				onDismiss={noop}
			/>,
		);
		expect(html).toContain('href="https://example.com/login"');
		expect(html).toContain('target="_blank"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html).toContain("example.com");
		expect(html).toContain("Sign in");
	});

	test("any other scheme is shown as text only, without a link", () => {
		const html = renderToStaticMarkup(
			<AttentionBar
				items={[{ id: 1, kind: "open_url", url: "javascript:alert(1)" }]}
				onUseText={noop}
				onDismiss={noop}
			/>,
		);
		expect(html).not.toContain("<a ");
		expect(html).toContain("javascript:alert(1)");
	});

	test("suggested composer text is offered, not applied", () => {
		const html = renderToStaticMarkup(
			<AttentionBar
				items={[{ id: 1, kind: "editor_text", text: "run the tests" }]}
				onUseText={noop}
				onDismiss={noop}
			/>,
		);
		expect(html).toContain("run the tests");
		expect(html).toContain("Use");
		expect(html).toContain("Dismiss");
	});
});

describe("SessionList", () => {
	let dom: FakeDom;
	beforeAll(async () => {
		dom = await installFakeDom();
	});
	afterAll(() => dom.uninstall());

	const client = new DaemonClient("ws://x/ws");
	const app = project("/p/app", [worktree("/p/app", { main: true }), worktree("/wt/x", { branch: "x" })]);
	const home = machineSummary({ id: "home", name: "Home Mac", gateway: true, projects: [app] });
	const away = machineSummary({
		id: "away",
		name: "Laptop",
		online: false,
		linkId: 0,
		projects: [project("/p/solo")],
	});
	const sessions = {
		home: [
			gatewaySession({ id: "a", projectRoot: "/p/app", worktreeRoot: "/p/app", unread: true }),
			gatewaySession({ id: "b", projectRoot: "/p/app", worktreeRoot: "/wt/x" }),
			gatewaySession({ id: "c" }),
		],
		away: [gatewaySession({ id: "a", projectRoot: "/p/solo", worktreeRoot: "/p/solo" })],
	};
	const render = (machine: string, projectRoot: string, worktreePath: string): string =>
		renderToStaticMarkup(
			<SessionList
				onBackend={noop}
				client={client}
				machines={[home, away]}
				sessions={sessions}
				selection={{ machine, project: projectRoot, worktree: worktreePath }}
				selected={null}
				onSelection={noop}
				onSelect={noop}
				accounts={noAccounts}
				onOpenHandoff={noop}
			/>,
		);

	test("lists the machines with their state, the gateway's own labelled", () => {
		const html = render("home", "", "");
		expect(html).toMatch(/class="machine-dots"[^>]*aria-label="3 [^"]*"/);
		expect(html).toContain("offline, cached");
		expect(count(html, 'class="machine-tag"')).toBe(1);
	});

	test("the focus filter is the project chip, naming the focused project or all of them; worktrees and project management live in its menu", () => {
		const focused = render("home", "/p/app", "");
		expect(focused).toMatch(/title="Project"[^>]*>.*?app<\/span><\/button>/);
		expect(render("home", "", "")).toMatch(/title="Project"[^>]*>.*?All projects<\/span><\/button>/);
		expect(focused).not.toContain("<select");
		expect(focused).not.toContain('name="worktree"');
		expect(focused).not.toContain('name="project-path"');
	});

	test("scopes the rows by project (all its worktrees), and marks only unread ones", () => {
		const all = render("home", "", "");
		expect(count(all, 'class="side-item')).toBe(3);
		expect(count(all, 'class="side-unread"')).toBe(1);
		expect(all).toContain('data-session="c" data-machine="home"');

		const inProject = render("home", "/p/app", "");
		expect(count(inProject, 'class="side-item')).toBe(2);
		expect(inProject).not.toContain('data-session="c"');

		// a worktree in the selection does not narrow the list further
		const inWorktree = render("home", "/p/app", "/wt/x");
		expect(count(inWorktree, 'class="side-item')).toBe(2);
		expect(inWorktree).toContain('data-session="a" data-machine="home"');
		expect(inWorktree).toContain('data-session="b" data-machine="home"');
	});

	test("an offline machine shows its cached sessions dimmed, with a note", () => {
		const html = render("away", "", "");
		expect(html).toContain("side-item--cached");
		expect(html).toContain('data-session="a" data-machine="away"');
		expect(html).toContain("Laptop is offline. The sessions below are the gateway&#x27;s cached list.");
	});

	test("rows of an offline machine whose session has a copy are marked and stay openable; the rest are only dimmed", () => {
		const replicaSessions = {
			away: [
				gatewaySession({ id: "a", replica: { state: "complete", asOf: 5_000, syncedAt: 6_000 } }),
				gatewaySession({ id: "b", replica: { state: "partial", asOf: 5_000, syncedAt: 6_000 } }),
				gatewaySession({ id: "c" }),
			],
			home: [gatewaySession({ id: "a", replica: { state: "complete", asOf: 5_000, syncedAt: 6_000 } })],
		};
		const html = (machine: string): string =>
			renderToStaticMarkup(
				<SessionList
					onBackend={noop}
					client={client}
					machines={[home, away]}
					sessions={replicaSessions}
					selection={{ machine, project: "", worktree: "" }}
					selected={null}
					onSelection={noop}
					onSelect={noop}
					accounts={noAccounts}
					onOpenHandoff={noop}
				/>,
			);
		const offlineHtml = html("away");
		expect(offlineHtml).toContain('data-session="a" data-machine="away" data-replica="complete"');
		expect(offlineHtml).toContain('data-session="b" data-machine="away" data-replica="partial"');
		expect(offlineHtml).not.toContain('data-session="c" data-machine="away" data-replica');
		expect(count(offlineHtml, 'class="side-replica"')).toBe(2);
		expect(offlineHtml).toContain("Copy held by the gateway, as of");
		expect(offlineHtml).toContain("incomplete: newer data was not copied");
		expect(count(offlineHtml, "side-item--replica")).toBe(2);
		expect(count(offlineHtml, "side-item--cached")).toBe(3);

		const onlineHtml = html("home"); // a copy only matters while the machine is away
		expect(onlineHtml).not.toContain("data-replica");
		expect(onlineHtml).not.toContain("side-replica");
	});

	test("a row's pull requests follow its project name, before the model", () => {
		const rows = {
			home: [
				gatewaySession({
					id: "a",
					cwd: "/p/app",
					access: "free",
					phase: "stored",
					model: "a/old",
					pullRequests: [{ url: "https://github.com/acme/app/pull/7" }],
				}),
				gatewaySession({ id: "b", cwd: "/p/app", access: "free", phase: "stored", model: "a/old" }),
			],
		};
		const html = renderToStaticMarkup(
			<SessionList
				onBackend={noop}
				client={client}
				machines={[home]}
				sessions={rows}
				selection={{ machine: "home", project: "", worktree: "" }}
				selected={null}
				onSelection={noop}
				onSelect={noop}
				accounts={noAccounts}
				onOpenHandoff={noop}
			/>,
		);
		const line = (id: string): string =>
			html.split(`data-session="${id}"`)[1]!.split('class="side-sub')[1]!.split('class="side-backend')[0]!;
		expect(line("a")).toMatch(/>app<.*#7.*>a\/old</);
		expect(line("b")).toContain(">app, a/old<");
	});

	test("hosted sessions lead the list, without their model; every row shows its time", () => {
		const rows = {
			home: [
				gatewaySession({ id: "stored", access: "free", phase: "stored", model: "a/old" }),
				gatewaySession({ id: "live", access: "hosted", phase: "idle", model: "a/live" }),
			],
		};
		const html = renderToStaticMarkup(
			<SessionList
				onBackend={noop}
				client={client}
				machines={[home]}
				sessions={rows}
				selection={{ machine: "home", project: "", worktree: "" }}
				selected={null}
				onSelection={noop}
				onSelect={noop}
				accounts={noAccounts}
				onOpenHandoff={noop}
			/>,
		);
		expect(html.indexOf('data-session="live"')).toBeLessThan(html.indexOf('data-session="stored"'));
		expect(html).not.toContain("a/live");
		expect(html).toContain("a/old");
		expect(count(html, 'class="side-time"')).toBe(2);
	});

	test("a long session list renders the first page with a Show more control, and always includes the selected row", () => {
		const many = Array.from({ length: 120 }, (_, i) =>
			gatewaySession({ id: `s-${i}`, title: `Session ${i}`, modifiedAt: 100_000 - i }),
		);
		const html = renderToStaticMarkup(
			<SessionList
				onBackend={noop}
				client={client}
				machines={[home]}
				sessions={{ home: many }}
				selection={{ machine: "home", project: "", worktree: "" }}
				selected={null}
				onSelection={noop}
				onSelect={noop}
				accounts={noAccounts}
				onOpenHandoff={noop}
			/>,
		);
		expect(count(html, 'data-session="')).toBe(80);
		expect(html).toContain("Show more (40 remaining)");

		const withDeepSelection = renderToStaticMarkup(
			<SessionList
				onBackend={noop}
				client={client}
				machines={[home]}
				sessions={{ home: many }}
				selection={{ machine: "home", project: "", worktree: "" }}
				selected={{ machine: "home", id: "s-95" }}
				onSelection={noop}
				onSelect={noop}
				accounts={noAccounts}
				onOpenHandoff={noop}
			/>,
		);
		expect(withDeepSelection).toContain('data-session="s-95"');
		expect(withDeepSelection).toContain("Show more (5 remaining)");
	});
});

describe("SessionList: New session", () => {
	class RecordingClient extends DaemonClient {
		requests: { machine: string; request: ClientRequest }[] = [];
		unreadOps: { kind: "unread" | "read"; machine: string; id: string; modifiedAt: number }[] = [];
		answer: Ack = { t: "ack", reqId: "", ok: true, data: { sessionId: "new1" } };
		/** When set, requests wait for the test to release them. */
		hold: Promise<void> | null = null;
		/** How many requests have produced an answer (including after a hold). */
		finished = 0;
		override request(machine: string, request: ClientRequest): Promise<Ack> {
			this.requests.push({ machine, request });
			return (this.hold ?? Promise.resolve()).then(() => {
				this.finished++;
				return this.answer;
			});
		}
		override markUnread(machine: string, info: Pick<GatewaySessionInfo, "id" | "modifiedAt">): Promise<Ack> {
			this.unreadOps.push({ kind: "unread", machine, id: info.id, modifiedAt: info.modifiedAt });
			return (this.hold ?? Promise.resolve()).then(() => {
				this.finished++;
				return this.answer;
			});
		}
		override markRead(machine: string, info: Pick<GatewaySessionInfo, "id" | "modifiedAt">): Promise<Ack> {
			this.unreadOps.push({ kind: "read", machine, id: info.id, modifiedAt: info.modifiedAt });
			return (this.hold ?? Promise.resolve()).then(() => {
				this.finished++;
				return this.answer;
			});
		}
	}

	let dom: FakeDom;
	beforeAll(async () => {
		dom = await installFakeDom();
	});
	afterAll(() => dom.uninstall());

	const app = project("/p/app", [worktree("/p/app", { main: true }), worktree("/wt/x", { branch: "x" })]);
	const solo = project("/p/solo");
	const home = machineSummary({ id: "home", name: "Home", projects: [app, solo] });

	interface Rig {
		client: RecordingClient;
		selected: (SessionRef | null)[];
		selections: Selection[];
		command: { current: NewSessionCommand | null };
		show(selected: SessionRef | null, next?: Selection, open?: boolean): Promise<void>;
		mount(options: {
			machine?: MachineSummary;
			sessions?: GatewaySessionInfo[];
			selection: Selection;
			selected?: SessionRef | null;
		}): Promise<Mounted>;
	}
	const rig = (): Rig => {
		const r: Rig = {
			client: new RecordingClient("ws://x/ws"),
			command: { current: null },
			selected: [],
			selections: [],
			show: async () => {
				throw new Error("show() is only available after mount");
			},
			mount: async ({ machine = home, sessions = [], selection, selected = null }) => {
				const list = (current: SessionRef | null, next = selection, open = false) => (
					<SessionList
						onBackend={noop}
						commandRef={r.command}
						client={r.client}
						machines={[machine]}
						sessions={{ [machine.id]: sessions }}
						selection={next}
						selected={current}
						onSelection={next => r.selections.push(next)}
						onSelect={ref => r.selected.push(ref)}
						accounts={{ ...noAccounts, open }}
						onOpenHandoff={noop}
					/>
				);
				const view = await dom.mount(list(selected));
				r.show = (current, next, open) => view.rerender(list(current, next, open));
				return view;
			},
		};
		return r;
	};
	const button = (view: Mounted) => view.query(".side-section .side-new-button")!;
	/** Opens a row's `...` action menu and clicks the named action. */
	const openRowMenu = async (view: Mounted, id: string): Promise<void> => {
		await view.click(`.side-item[data-session="${id}"] .side-menu-btn`);
	};
	const clickRowAction = async (view: Mounted, id: string, action: string): Promise<void> => {
		await openRowMenu(view, id);
		await view.click(`.side-item[data-session="${id}"] [data-action="${action}"]`);
	};
	/** Closes a hosted session from its `...` menu. */
	const closeRow = async (view: Mounted, id: string): Promise<void> => {
		await clickRowAction(view, id, "close");
	};

	test("the sort menu reorders the rows, and each row shows the time it is sorted by", async () => {
		const at = (day: number): number => new Date(2020, 0, day, 12).getTime();
		const view = await rig().mount({
			sessions: [
				gatewaySession({ id: "a", title: "b2", access: "free", createdAt: at(1), modifiedAt: at(9) }),
				gatewaySession({ id: "b", title: "b10", access: "free", createdAt: at(5), modifiedAt: at(6) }),
			],
			selection: { machine: "home", project: "", worktree: "" },
		});
		const rows = () => view.queryAll(".side-item").map(el => el.getAttribute("data-session"));
		const times = () =>
			view.queryAll(".side-time").map(el => el.getAttribute("dateTime") ?? el.getAttribute("datetime"));
		expect(rows()).toEqual(["a", "b"]);
		expect(times()).toEqual([new Date(at(9)).toISOString(), new Date(at(6)).toISOString()]);
		await view.click(".side-sort-button");
		await view.click('[data-sort="created"]');
		expect(rows()).toEqual(["b", "a"]);
		expect(times()).toEqual([new Date(at(5)).toISOString(), new Date(at(1)).toISOString()]);
		await view.click(".side-sort-button");
		await view.click('[data-sort="name"]');
		expect(rows()).toEqual(["a", "b"]);
		await view.unmount();
	});

	test("rename opens from the action menu, cancels on Escape or blur, and only submit sends the draft", async () => {
		Object.assign(dom.document.documentElement, { dataset: {} });
		const r = rig();
		const view = await r.mount({
			sessions: [gatewaySession({ id: "a", title: "Original" })],
			selection: { machine: "home", project: "", worktree: "" },
		});
		await clickRowAction(view, "a", "rename");
		await view.type("input[name=title]", "Discarded");
		await view.act(() => {
			view.query("input[name=title]")!.dispatchEvent(Object.assign(makeEvent("keydown"), { key: "Escape" }));
		});
		expect(view.query(".side-rename")).toBeNull();
		expect(view.query(".side-name")?.textContent).toContain("Original");
		expect(r.client.requests).toEqual([]);

		await clickRowAction(view, "a", "rename");
		await view.type("input[name=title]", "Also discarded");
		await view.act(() => {
			view.query("input[name=title]")!.dispatchEvent(makeEvent("focusout"));
		});
		expect(view.query(".side-rename")).toBeNull();
		expect(r.client.requests).toEqual([]);

		await clickRowAction(view, "a", "rename");
		await view.type("input[name=title]", "Saved");
		await view.act(() => {
			view.query(".side-rename")!.dispatchEvent(makeEvent("submit"));
		});
		await view.until(() => view.query(".side-rename") === null);
		expect(r.client.requests).toEqual([
			{ machine: "home", request: { t: "session.rename", sessionId: "a", title: "Saved" } },
		]);
		await view.unmount();
	});

	test("creates at once in the selection's worktree of the focused project, and opens the new session", async () => {
		const r = rig();
		const view = await r.mount({ selection: { machine: "home", project: "/p/app", worktree: "/wt/x" } });
		expect(button(view).getAttribute("type")).toBe("button");
		expect(button(view).hasAttribute("disabled")).toBe(false);
		expect(button(view).getAttribute("title")).toBe("New session in /wt/x");
		expect(view.query(".side-new-hint")).toBeNull();
		await view.click(".side-section .side-new-button");
		await view.until(() => r.selected.length > 0);
		await view.click(".side-section .side-new-button");
		expect(r.client.requests).toEqual([
			{ machine: "home", request: { t: "session.create", cwd: "/wt/x", creationId: expect.any(String) } },
		]);
		expect(r.selected).toEqual([{ machine: "home", id: "new1" }]);
		await view.unmount();
	});

	test("an ambiguous project waits for a worktree choice; an invalid worktree never falls back", async () => {
		const r = rig();
		const selection = { machine: "home", project: "/p/app", worktree: "" };
		const view = await r.mount({ selection });
		await view.click(".side-new-button");
		expect(r.client.requests).toEqual([]);
		await view.click("[data-worktree='/wt/x']");
		await view.until(() => r.selected.length > 0);
		expect(r.client.requests[0]!.request).toMatchObject({ t: "session.create", cwd: "/wt/x" });
		await r.show(null, { ...selection, worktree: "/gone" });
		expect(button(view).hasAttribute("disabled")).toBe(true);
		await view.unmount();
	});

	test("All projects puts the most recent registered target first but never chooses it automatically", async () => {
		const r = rig();
		const sessions = [
			gatewaySession({ id: "o", cwd: "/p/app", projectRoot: "/p/app", worktreeRoot: "/p/app", modifiedAt: 10 }),
			gatewaySession({ id: "loose", cwd: "/home/me/notes", modifiedAt: 99 }), // outside every project
			gatewaySession({ id: "n", cwd: "/p/solo", projectRoot: "/p/solo", worktreeRoot: "/p/solo", modifiedAt: 50 }),
		];
		const view = await r.mount({ sessions, selection: { machine: "home", project: "", worktree: "" } });
		await view.click(".side-section .side-new-button");
		expect(r.client.requests).toEqual([]);
		expect(view.query("[data-worktree]")?.getAttribute("data-worktree")).toBe("/p/solo");
		await view.click("[data-worktree='/p/app']");
		await view.until(() => r.selected.length > 0);
		expect(r.client.requests[0]?.request).toMatchObject({ t: "session.create", cwd: "/p/app" });
		await view.unmount();
	});

	test("with all projects focused and no session to go by, the machine's only project is the target", async () => {
		const r = rig();
		const only = machineSummary({ id: "home", name: "Home", projects: [solo] });
		const view = await r.mount({ machine: only, selection: { machine: "home", project: "", worktree: "" } });
		expect(button(view).getAttribute("title")).toBe("New session in /p/solo");
		await view.unmount();
	});

	const chats = {
		...project("/s/chats", [worktree("/s/chats", { main: true, directory: true })]),
		chats: true as const,
	};

	test("a chat without a project is offered whatever project is focused, and starts in the chats directory", async () => {
		const r = rig();
		const machine = machineSummary({ id: "home", name: "Home", projects: [chats, solo] });
		const view = await r.mount({ machine, selection: { machine: "home", project: "/p/solo", worktree: "/p/solo" } });
		await view.click(".side-new-button");
		expect(r.client.requests).toEqual([]);
		await view.click("[data-worktree='/s/chats']");
		await view.until(() => r.selected.length > 0);
		expect(r.client.requests[0]?.request).toMatchObject({ t: "session.create", cwd: "/s/chats" });
		await view.unmount();
	});

	test("a machine without projects starts a chat at once; a focused project without worktrees asks first", async () => {
		const r = rig();
		const gone = project("/p/gone", []);
		const machine = machineSummary({ id: "home", name: "Home", projects: [chats, gone] });
		const view = await r.mount({ machine, selection: { machine: "home", project: "/p/gone", worktree: "" } });
		await view.click(".side-new-button");
		expect(r.client.requests).toEqual([]);
		await r.show(null, { machine: "home", project: "", worktree: "" });
		await view.click(".side-new-button");
		await view.until(() => r.selected.length > 0);
		expect(r.client.requests[0]?.request).toMatchObject({ t: "session.create", cwd: "/s/chats" });
		await view.unmount();
	});

	test("switching filters alone never starts or moves a session", async () => {
		const r = rig();
		const view = await r.mount({ selection: { machine: "home", project: "", worktree: "" } });
		expect(button(view).hasAttribute("disabled")).toBe(false);
		await view.click(".env .chip--button[title=Project]");
		await view.click(".env .project-option[data-project='/p/app']");
		expect(r.selections).toEqual([{ machine: "home", project: "/p/app", worktree: "" }]);
		await view.click(".env .chip--button[title=Project]");
		expect(view.query(".env .project-option[aria-selected=true]")?.textContent).toBe("All projects");
		await view.click(".env .project-option[data-project='']");
		expect(r.selections.at(-1)).toEqual({ machine: "home", project: "", worktree: "" });
		expect(r.client.requests).toEqual([]); // nothing is created by picking
		await view.click(".side-section .side-new-button");
		expect(r.client.requests).toEqual([]);
		await view.unmount();
	});

	test("a machine with no project says to add one, and the focus chip can add the first one", async () => {
		const r = rig();
		r.client.answer = { t: "ack", reqId: "", ok: true, data: project("/home/me/blog") };
		const bare = machineSummary({ id: "home", name: "Home" });
		const view = await r.mount({ machine: bare, selection: { machine: "home", project: "", worktree: "" } });
		expect(button(view).getAttribute("title")).toBe("Add a project first.");
		expect(view.query(".side-new-hint")?.textContent).toContain("Add a project first.");
		await view.click(".env .chip--button[title=Project]");
		await view.type("input[name=project-path]", "~/blog");
		await view.act(() => {
			view.query(".project-add")!.dispatchEvent(makeEvent("submit"));
		});
		await view.until(() => r.selections.length > 0);
		expect(r.client.requests).toEqual([{ machine: "home", request: { t: "project.add", path: "~/blog" } }]);
		expect(r.selections).toEqual([{ machine: "home", project: "/home/me/blog", worktree: "/home/me/blog" }]);
		expect(r.selected).toEqual([]);
		await view.unmount();
	});

	test("an offline machine cannot start one: disabled, the reason in the tooltip, no hint", async () => {
		const r = rig();
		const offline = machineSummary({ ...home, online: false });
		const view = await r.mount({
			machine: offline,
			selection: { machine: "home", project: "/p/solo", worktree: "/p/solo" },
		});
		expect(button(view).hasAttribute("disabled")).toBe(true);
		expect(button(view).getAttribute("title")).toBe("Home is offline.");
		expect(view.query(".side-new-hint")).toBeNull(); // a project cannot be added to a machine that is away
		await view.click(".side-section .side-new-button");
		expect(r.client.requests).toEqual([]);
		await view.unmount();
	});

	test("a refused create shows the error in the sidebar and opens nothing", async () => {
		const r = rig();
		r.client.answer = { t: "ack", reqId: "", ok: false, error: "omp is not installed" };
		const view = await r.mount({ selection: { machine: "home", project: "/p/solo", worktree: "/p/solo" } });
		await view.click(".side-section .side-new-button");
		await view.until(() => view.query(".form-error") !== null);
		expect(view.query(".form-error")?.textContent).toContain("omp is not installed");
		expect(r.selected).toEqual([]);
		expect(button(view).hasAttribute("disabled")).toBe(false); // can retry
		await view.click(".form-error button[aria-label=Dismiss]");
		expect(view.query(".form-error")).toBeNull();
		await view.unmount();
	});

	test("an ack without a session id is reported, not followed", async () => {
		const r = rig();
		r.client.answer = { t: "ack", reqId: "", ok: true, data: {} };
		const view = await r.mount({ selection: { machine: "home", project: "/p/solo", worktree: "/p/solo" } });
		await view.click(".side-section .side-new-button");
		await view.until(() => view.query(".form-error") !== null);
		expect(view.query(".form-error")?.textContent).toContain("the daemon did not report the new session");
		expect(r.selected).toEqual([]);
		await view.unmount();
	});

	test("while a session starts, a placeholder leads the list and the button stays busy", async () => {
		const r = rig();
		const { promise, resolve: release } = Promise.withResolvers<void>();
		r.client.hold = promise;
		const view = await r.mount({
			sessions: [gatewaySession({ id: "a", title: "Existing" })],
			selection: { machine: "home", project: "/p/solo", worktree: "/p/solo" },
		});
		await view.click(".side-section .side-new-button");
		await view.until(() => view.query("[data-testid=session-starting]") !== null);
		const row = view.query("[data-testid=session-starting]")!;
		expect(row.getAttribute("aria-busy")).toBe("true");
		expect(row.textContent).toContain("New session");
		expect(row.textContent).toContain("/p/solo");
		expect(row.textContent).toContain("starting…");
		expect(button(view).hasAttribute("disabled")).toBe(true);
		expect(button(view).getAttribute("aria-busy")).toBe("true");
		expect(button(view).getAttribute("title")).toBe("Starting omp…");
		release();
		await view.until(() => r.selected.length > 0);
		expect(view.query("[data-testid=session-starting]")).toBeNull();
		expect(button(view).hasAttribute("disabled")).toBe(false);
		expect(r.selected).toEqual([{ machine: "home", id: "new1" }]);
		await view.unmount();
	});

	const a = { machine: "home", project: "/p/app", worktree: "/wt/x" };
	const b = { machine: "home", project: "/p/solo", worktree: "/p/solo" };
	for (const action of ["return", "accounts", "search"]) {
		test(`slow create loses navigation after ${action}`, async () => {
			const r = rig();
			const hold = Promise.withResolvers<void>();
			r.client.hold = hold.promise;
			const view = await r.mount({ selection: a });
			await view.click(".side-new-button");
			if (action === "return") {
				await r.show(null, b);
				expect(view.query("[data-testid=session-starting]")?.textContent).toContain("/wt/x");
				await r.show(null, a);
			} else if (action === "accounts") await r.show(null, a, true);
			else await view.click(".side-search-toggle");
			hold.resolve();
			await view.until(() => r.client.finished === 1);
			expect(r.selected).toEqual([]);
			await view.unmount();
		});
	}

	for (const order of ["AB", "BA"]) {
		test(`parallel projects completing ${order}: only B opens; /new uses chat A and joins A`, async () => {
			const r = rig();
			const holds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			r.client.hold = holds[0]!.promise;
			const selected = { machine: "home", id: "chat" };
			const view = await r.mount({
				selection: a,
				selected,
				sessions: [gatewaySession({ id: "chat", projectRoot: a.project, worktreeRoot: a.worktree })],
			});
			await view.click(".side-new-button");
			await r.show(selected, b);
			const command = r.command.current!("omp");
			expect(button(view).hasAttribute("disabled")).toBe(false);
			r.client.hold = holds[1]!.promise;
			await view.click(".side-new-button");
			expect(r.client.requests.map(x => x.request)).toMatchObject([{ cwd: a.worktree }, { cwd: b.worktree }]);
			for (const name of order) {
				r.client.answer = { t: "ack", reqId: "", ok: true, data: { sessionId: name } };
				holds[name === "A" ? 0 : 1]!.resolve();
				await view.until(() => r.client.finished === order.indexOf(name) + 1);
			}
			expect(await command).toBeNull();
			expect(r.selected).toEqual([{ machine: "home", id: "B" }]);
			await view.unmount();
		});
	}

	test("a list update before a lost acknowledgement replaces the pending row without opening twice", async () => {
		const r = rig();
		const sessions: GatewaySessionInfo[] = [];
		const hold = Promise.withResolvers<void>();
		r.client.hold = hold.promise;
		r.client.answer = { t: "ack", reqId: "", ok: false, error: "connection lost" };
		const view = await r.mount({ selection: b, sessions });
		await view.click(".side-new-button");
		const req = r.client.requests[0]!.request;
		if (req.t !== "session.create") throw new Error("expected create");
		sessions.push(
			gatewaySession({ id: "late", projectRoot: b.project, worktreeRoot: b.worktree, creationId: req.creationId }),
		);
		await r.show(null, b);
		expect(view.query("[data-testid=session-starting]")).toBeNull();
		hold.resolve();
		await view.until(() => r.client.finished > 0);
		expect(view.query(".form-error")).toBeNull();
		expect(r.selected).toEqual([]);
		await view.unmount();
	});

	for (const error of ["request timed out", "connection lost"]) {
		test(`${error}: retry uses the same creation key`, async () => {
			const r = rig();
			const view = await r.mount({ selection: b });
			r.client.answer = { t: "ack", reqId: "", ok: false, error };
			await view.click(".side-new-button");
			await view.until(() => !!view.query(".form-error"));
			r.client.answer = { t: "ack", reqId: "", ok: true, data: { sessionId: "recovered" } };
			await view.click(".form-error button");
			await view.until(() => r.selected.length === 1);
			expect(r.client.requests[1]).toEqual(r.client.requests[0]!);
			expect(r.selected[0]?.id).toBe("recovered");
			await view.unmount();
		});
	}

	test("a session opened while one starts stays open; the new one is not selected", async () => {
		const r = rig();
		const { promise, resolve: release } = Promise.withResolvers<void>();
		r.client.hold = promise;
		const view = await r.mount({
			sessions: [gatewaySession({ id: "a", title: "Existing" })],
			selection: { machine: "home", project: "/p/solo", worktree: "/p/solo" },
		});
		await view.click(".side-section .side-new-button");
		expect(view.query("[data-testid=session-starting]")).not.toBeNull();
		await r.show({ machine: "home", id: "a" });
		release();
		await view.until(() => r.client.finished > 0);
		expect(view.query("[data-testid=session-starting]")).toBeNull();
		expect(r.selected).toEqual([]);
		await view.unmount();
	});

	test("while a session closes, its row stays and says closing; the rest of the list stays usable", async () => {
		const r = rig();
		const { promise, resolve: release } = Promise.withResolvers<void>();
		r.client.hold = promise;
		const view = await r.mount({
			sessions: [
				gatewaySession({ id: "a", title: "Keep", cwd: "/p/solo", projectRoot: "/p/solo", worktreeRoot: "/p/solo" }),
				gatewaySession({ id: "b", title: "Drop", cwd: "/p/solo", projectRoot: "/p/solo", worktreeRoot: "/p/solo" }),
			],
			selection: { machine: "home", project: "/p/solo", worktree: "/p/solo" },
		});
		await closeRow(view, "b");
		const row = view.query('.side-item[data-session="b"]')!;
		expect(row.querySelector("[data-testid=session-closing]")?.textContent).toBe("closing…");
		expect(row.querySelector(".side-menu-btn")).toBeNull();
		expect(view.query('.side-item[data-session="a"] .side-menu-btn')).not.toBeNull();
		expect(button(view).hasAttribute("disabled")).toBe(false);
		release();
		await view.until(() => r.client.finished > 0);
		expect(view.query("[data-testid=session-closing]")).toBeNull();
		expect(view.query('.side-item[data-session="b"] .side-menu-btn')).not.toBeNull();
		expect(r.selected).toEqual([]);
		await view.unmount();
	});

	test("closing the open session clears the selection; one picked while it closed stays", async () => {
		const sessions = [gatewaySession({ id: "a", title: "Open" }), gatewaySession({ id: "b", title: "Other" })];
		const selection: Selection = { machine: "home", project: "", worktree: "" };

		const cleared = rig();
		const first = Promise.withResolvers<void>();
		cleared.client.hold = first.promise;
		const open = await cleared.mount({ sessions, selection, selected: { machine: "home", id: "a" } });
		await closeRow(open, "a");
		expect(open.query("[data-testid=session-closing]")).not.toBeNull();
		first.resolve();
		await open.until(() => cleared.selected.length > 0);
		expect(cleared.selected).toEqual([null]);
		expect(open.query("[data-testid=session-closing]")).toBeNull();
		await open.unmount();

		const kept = rig();
		const second = Promise.withResolvers<void>();
		kept.client.hold = second.promise;
		const view = await kept.mount({ sessions, selection, selected: { machine: "home", id: "a" } });
		await closeRow(view, "a");
		expect(view.query("[data-testid=session-closing]")).not.toBeNull();
		await kept.show({ machine: "home", id: "b" });
		second.resolve();
		await view.until(() => kept.client.finished > 0);
		expect(view.query("[data-testid=session-closing]")).toBeNull();
		expect(kept.selected).toEqual([]);
		await view.unmount();
	});

	test("delete opens a confirmation popup; Cancel keeps the session, Delete sends session.delete and clears selection", async () => {
		const r = rig();
		const view = await r.mount({
			sessions: [gatewaySession({ id: "a", title: "Old thread" })],
			selection: { machine: "home", project: "", worktree: "" },
			selected: { machine: "home", id: "a" },
		});
		await clickRowAction(view, "a", "delete");
		expect(r.client.requests).toEqual([]);
		const dialog = view.query('[data-testid="session-confirm-dialog"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.querySelector('[role="alertdialog"]')).not.toBeNull();
		expect(dialog?.textContent).toContain("Delete session?");
		expect(dialog?.textContent).toContain("Old thread");

		await view.click(".confirm-cancel");
		expect(view.query('[data-testid="session-confirm-dialog"]')).toBeNull();
		expect(r.client.requests).toEqual([]);

		// Error stays visible inside the popup so the user can retry or cancel.
		r.client.answer = { t: "ack", reqId: "", ok: false, error: "busy in another omp" };
		await clickRowAction(view, "a", "delete");
		await view.click(".confirm-accept");
		await view.until(() => view.query(".confirm-dialog .form-error") !== null);
		expect(view.query(".confirm-dialog .form-error")?.textContent).toBe("busy in another omp");
		expect(r.selected).toEqual([]);

		r.client.answer = { t: "ack", reqId: "", ok: true };
		await view.click(".confirm-accept");
		await view.until(() => view.query('[data-testid="session-confirm-dialog"]') === null);
		expect(r.client.requests).toEqual([
			{ machine: "home", request: { t: "session.delete", sessionId: "a" } },
			{ machine: "home", request: { t: "session.delete", sessionId: "a" } },
		]);
		expect(r.selected).toEqual([null]);
		await view.unmount();
	});

	test("action menu switches between Close and Resume, and prompts in a popup when takeover confirmation is needed", async () => {
		const r = rig();
		const view = await r.mount({
			sessions: [
				gatewaySession({ id: "live", title: "Live", access: "hosted", phase: "idle" }),
				gatewaySession({ id: "stored", title: "Stored", access: "free", phase: "stored" }),
				gatewaySession({ id: "held", title: "Held", access: "held", phase: "stored" }),
			],
			selection: { machine: "home", project: "", worktree: "" },
		});

		await openRowMenu(view, "live");
		expect(view.query('.side-item[data-session="live"] [data-action="close"]')).not.toBeNull();
		expect(view.query('.side-item[data-session="live"] [data-action="resume"]')).toBeNull();
		await openRowMenu(view, "live"); // close menu

		await openRowMenu(view, "held");
		expect(view.query('.side-item[data-session="held"] [data-action="resume"]')?.hasAttribute("disabled")).toBe(true);
		expect(view.query('.side-item[data-session="held"] [data-action="delete"]')?.hasAttribute("disabled")).toBe(true);
		await openRowMenu(view, "held"); // close menu

		r.client.answer = {
			t: "ack",
			reqId: "",
			ok: false,
			code: "confirm_takeover",
			error: "Created outside omp-web.",
		};
		await clickRowAction(view, "stored", "resume");
		await view.until(() => view.query('[data-testid="session-confirm-dialog"]') !== null);
		expect(view.query(".confirm-dialog")?.textContent).toContain("Created outside omp-web.");

		r.client.answer = { t: "ack", reqId: "", ok: true, data: { sessionId: "stored" } };
		await view.click(".confirm-accept");
		await view.until(() => view.query('[data-testid="session-confirm-dialog"]') === null);
		expect(r.client.requests).toEqual([
			{ machine: "home", request: { t: "session.resume", sessionId: "stored", confirm: false } },
			{ machine: "home", request: { t: "session.resume", sessionId: "stored", confirm: true } },
		]);
		await view.unmount();
	});

	test("action menu toggles Mark as unread and Mark as read (even while the machine is offline)", async () => {
		const r = rig();
		const offline = machineSummary({ ...home, online: false });
		const view = await r.mount({
			machine: offline,
			sessions: [
				gatewaySession({ id: "read1", title: "Read", modifiedAt: 100, unread: false }),
				gatewaySession({ id: "unread1", title: "Unread", modifiedAt: 200, unread: true }),
			],
			selection: { machine: "home", project: "", worktree: "" },
		});

		await openRowMenu(view, "read1");
		expect(view.query('.side-item[data-session="read1"] [data-action="rename"]')?.hasAttribute("disabled")).toBe(
			true,
		);
		expect(view.query('.side-item[data-session="read1"] [data-action="delete"]')?.hasAttribute("disabled")).toBe(
			true,
		);
		expect(view.query('.side-item[data-session="read1"] [data-action="mark-unread"]')?.hasAttribute("disabled")).toBe(
			false,
		);
		await view.click('.side-item[data-session="read1"] [data-action="mark-unread"]');
		await clickRowAction(view, "unread1", "mark-read");

		expect(r.client.unreadOps).toEqual([
			{ kind: "unread", machine: "home", id: "read1", modifiedAt: 100 },
			{ kind: "read", machine: "home", id: "unread1", modifiedAt: 200 },
		]);
		await view.unmount();
	});
});

describe("Banners", () => {
	describe("connection state", () => {
		let dom: FakeDom;
		beforeAll(async () => {
			dom = await installFakeDom();
		});
		afterAll(() => dom.uninstall());
		const setVisibility = (view: Mounted, state: DocumentVisibilityState): Promise<void> =>
			view.act(() => {
				dom.document.visibilityState = state;
				dom.document.dispatchEvent(makeEvent("visibilitychange", false));
			});
		const wait = (view: Mounted, ms: number): Promise<void> => view.act(() => Bun.sleep(ms));

		test("a loss shows only once it outlasts the grace period, and goes with the reconnect", async () => {
			const view = await dom.mount(<Banners phase="reconnecting" machine={undefined} graceMs={30} />);
			expect(view.query(".banner")).toBeNull();
			await view.rerender(<Banners phase="open" machine={undefined} graceMs={30} />);
			await wait(view, 60);
			expect(view.query(".banner")).toBeNull();

			await view.rerender(<Banners phase="reconnecting" machine={undefined} graceMs={30} />);
			await wait(view, 60);
			expect(view.query(".banner")?.textContent).toContain("Connection lost");
			await view.rerender(<Banners phase="open" machine={undefined} graceMs={30} />);
			expect(view.query(".banner")).toBeNull();
			await view.unmount();
		});

		test("time in the background does not count: the grace period starts when the page is visible again", async () => {
			const view = await dom.mount(<Banners phase="open" machine={undefined} graceMs={30} />);
			await setVisibility(view, "hidden");
			await view.rerender(<Banners phase="reconnecting" machine={undefined} graceMs={30} />);
			await wait(view, 60);
			expect(view.query(".banner")).toBeNull();
			await setVisibility(view, "visible");
			expect(view.query(".banner")).toBeNull();
			await wait(view, 60);
			expect(view.query(".banner")).not.toBeNull();
			await view.unmount();
		});
	});

	test("shows the omp warnings of the machine being looked at, named", () => {
		const machine = machineSummary({
			id: "m",
			name: "Laptop",
			omp: { version: "2.0.0", expectedVersion: "1.0.0", versionMismatch: true },
			leaseWarnings: ["HOME differs"],
		});
		const html = renderToStaticMarkup(<Banners phase="open" machine={machine} />);
		expect(html).toContain("Laptop: installed omp 2.0.0 differs");
		expect(html).toContain("Laptop: session ownership checks may be unreliable: HOME differs");
		expect(renderToStaticMarkup(<Banners phase="open" machine={machineSummary()} />)).toBe("");
	});
});

describe("ReplicaBanner", () => {
	const now = Date.UTC(2026, 10, 12, 12, 0, 0);

	test("names the machine, says it is offline, and gives both times relative and absolute", () => {
		const html = renderToStaticMarkup(
			<ReplicaBanner
				machine="Laptop"
				replica={{ state: "complete", asOf: now - 3 * 3_600_000, syncedAt: now - 5 * 60_000 }}
				now={now}
			/>,
		);
		expect(html).toContain('data-state="complete"');
		expect(html).toContain("replica of Laptop (offline)");
		expect(html).toContain("5 minutes ago");
		expect(html).toContain("3 hours ago");
		expect(html).toContain(`dateTime="${new Date(now - 5 * 60_000).toISOString()}"`);
		expect(html).toContain("2026"); // the absolute time
		expect(html).not.toContain("newer data");
	});

	test("a partial copy warns that the end of the transcript may be missing", () => {
		const html = renderToStaticMarkup(
			<ReplicaBanner machine="Laptop" replica={{ state: "partial", asOf: now, syncedAt: now }} now={now} />,
		);
		expect(html).toContain('data-state="partial"');
		expect(html).toContain("Laptop had newer data that was not copied");
	});
});

describe("UiRequestDialog: ask tool selects", () => {
	let dom: FakeDom;
	beforeAll(async () => {
		dom = await installFakeDom();
	});
	afterAll(() => dom.uninstall());

	const isChecked = (view: Mounted, value: string): boolean => {
		const input = view
			.queryAll(".uireq-opt")
			.find(l => l.textContent === value)
			?.querySelector("input");
		return input !== null && input !== undefined && "checked" in input && input.checked === true;
	};
	const pick = async (view: Mounted, value: string): Promise<void> => {
		const input = view
			.queryAll(".uireq-opt")
			.find(l => l.textContent === value)!
			.querySelector("input")!;
		await view.act(() => {
			Object.assign(input, { checked: !("checked" in input && input.checked) }); // as the browser does before the click's change
			input.click();
		});
	};

	test("a checkbox prompt shows what is checked, and a toggle shows at once while omp re-asks", async () => {
		const answers: UiResponseBody[] = [];
		const view = await dom.mount(
			<UiRequestDialog
				request={{
					id: "u1",
					method: "select",
					title: "(1 selected) Fruits",
					options: ["Apple", "Banana", "Other (type your own)", "✓ Done selecting"],
					selectionMarker: "checkbox",
					checkedIndices: [1],
					markableCount: 3,
				}}
				onRespond={a => answers.push(a)}
			/>,
		);
		expect(isChecked(view, "Apple")).toBe(false);
		expect(isChecked(view, "Banana")).toBe(true);
		expect(view.queryAll(".uireq-opt")).toHaveLength(3); // Done is an action, not a row
		await pick(view, "Apple");
		expect(answers).toEqual([{ value: "Apple" }]);
		expect(isChecked(view, "Apple")).toBe(true);
		await view.unmount();
	});

	test("a radio prompt opens on omp's row and answers only on Submit", async () => {
		const answers: UiResponseBody[] = [];
		const view = await dom.mount(
			<UiRequestDialog
				request={{
					id: "u2",
					method: "select",
					title: "Drink",
					options: ["Tea", "Coffee", "Other (type your own)"],
					selectionMarker: "radio",
					initialIndex: 0,
				}}
				onRespond={a => answers.push(a)}
			/>,
		);
		expect(isChecked(view, "Tea")).toBe(true);
		await pick(view, "Coffee");
		expect(isChecked(view, "Tea")).toBe(false);
		expect(answers).toEqual([]);
		await view.click(".uireq-options .btn--primary");
		expect(answers).toEqual([{ value: "Coffee" }]);
		await view.unmount();
	});

	test("an HTML form submits omp's data shape, Other text included, only once every constraint holds", async () => {
		const answers: UiResponseBody[] = [];
		const html = `<form><input type="hidden" name="v" value="1">
			<fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
				<label><input type="radio" name="db" value="pg"> Postgres</label>
			</fieldset>
			<label>Port <input type="number" name="port" min="1" required></label></form>`;
		const view = await dom.mount(
			<UiRequestDialog request={{ id: "f1", method: "form", html }} onRespond={a => answers.push(a)} />,
		);
		expect(view.query("legend")?.textContent).toBe("Database");
		expect(isChecked(view, "SQLite")).toBe(true);
		await view.click(".uireq-options .btn--primary");
		expect(answers).toEqual([]);
		expect(view.query(".uireq-error")?.textContent).toBe("Required");

		await view.type("input[name=port]", "8080");
		await view.type(".uireq-other .uireq-input", "mysql");
		expect(isChecked(view, "SQLite")).toBe(false);
		await view.click(".uireq-options .btn--primary");
		expect(answers).toEqual([{ data: { v: "1", db: "mysql", port: 8080 } }]);
		await view.unmount();
	});

	const deck = `<form><p>Review</p><booldeck yes="Keep" no="Change">
		<card name="a"><p>First</p><img src="/tmp/a.png" alt="shot"></card>
		<card name="b"><p>Second</p></card>
		<card name="c"><p>Third</p></card>
		<card name="d"><p>Fourth</p></card>
	</booldeck></form>`;

	test("a booldeck's cards are answered yes or no; undecided and taken-back ones are left out", async () => {
		const answers: UiResponseBody[] = [];
		const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
		const view = await dom.mount(
			<UiRequestDialog
				request={{ id: "f-deck", method: "form", html: deck, images: { "/tmp/a.png": dataUrl } }}
				onRespond={a => answers.push(a)}
			/>,
		);
		expect(view.query("img.uireq-img")?.getAttribute("src")).toBe(dataUrl);
		const press = async (card: number, label: string): Promise<void> => {
			const button = view
				.queryAll(".uireq-verdict")
				[card]!.querySelectorAll("button")
				.find(b => b.textContent.includes(label))!;
			await view.act(() => button.click());
		};
		await press(0, "Keep");
		await press(1, "Keep");
		await press(1, "Change");
		await press(2, "Keep");
		await press(2, "Keep");
		expect(view.query(".uireq-progress")?.textContent).toBe("2 of 4 answered");
		await view.click(".uireq-submit .btn--primary");
		expect(answers).toEqual([{ data: { a: true, b: false } }]);
		await view.unmount();
	});

	test("a booldeck card swiped right is a yes, left a no; a short or vertical drag changes nothing", async () => {
		const answers: UiResponseBody[] = [];
		const view = await dom.mount(
			<UiRequestDialog request={{ id: "f-swipe", method: "form", html: deck }} onRespond={a => answers.push(a)} />,
		);
		const drag = async (card: number, dx: number, dy: number, end = "pointerup"): Promise<void> => {
			const target = view.queryAll(".uireq-card")[card]!;
			const fire = (type: string, clientX: number, clientY: number): Promise<void> =>
				view.act(
					() =>
						void target.dispatchEvent(
							Object.assign(makeEvent(type), { button: 0, pointerId: 1, clientX, clientY }),
						),
				);
			await fire("pointerdown", 200, 200);
			await fire("pointermove", 200 + dx / 2, 200 + dy / 2);
			await fire("pointermove", 200 + dx, 200 + dy);
			await fire(end, 200 + dx, 200 + dy);
		};
		await drag(0, 100, 10);
		await drag(0, 100, 10); // the same side again keeps the verdict
		await drag(1, 100, 0);
		await drag(1, -100, 0);
		await drag(2, 60, 0);
		await drag(2, 100, 120);
		await drag(3, 100, 0, "pointercancel");
		expect(view.queryAll(".uireq-card--swiping")).toHaveLength(0);
		expect(view.query(".uireq-progress")?.textContent).toBe("2 of 4 answered");
		await view.click(".uireq-submit .btn--primary");
		expect(answers).toEqual([{ data: { a: true, b: false } }]);
		await view.unmount();
	});

	test("a remounted form goes on from the verdicts already given", async () => {
		let draft: FormDraft | undefined;
		const answers: UiResponseBody[] = [];
		const dialog = () => (
			<UiRequestDialog
				request={{ id: "f-draft", method: "form", html: deck }}
				draft={draft}
				onDraft={next => {
					draft = next;
				}}
				onRespond={a => answers.push(a)}
			/>
		);
		const first = await dom.mount(dialog());
		await first.act(() => first.queryAll(".uireq-verdict")[0]!.querySelectorAll("button")[1]!.click());
		await first.unmount();
		const second = await dom.mount(dialog());
		expect(second.query(".uireq-progress")?.textContent).toBe("1 of 4 answered");
		await second.click(".uireq-submit .btn--primary");
		expect(answers).toEqual([{ data: { a: true } }]);
		await second.unmount();
	});

	test("a recorded booldeck calls cards skipped only once answers were submitted", async () => {
		const form = parseHtmlForm(deck);
		const view = await dom.mount(<FormRecord form={form} data={null} />);
		expect(view.queryAll(".uireq-q")).toHaveLength(4);
		expect(view.queryAll(".uireq-answer")).toHaveLength(0);
		await view.rerender(<FormRecord form={form} data={{ a: true, b: false }} />);
		expect(view.queryAll(".uireq-answer").map(el => el.textContent)).toEqual([
			"✓ Keep",
			"✗ Change",
			"— skipped",
			"— skipped",
		]);
		await view.unmount();
	});

	test("an HTML form renders resolved local images, inline SVGs with xmlns, and opens them in ImageViewer", async () => {
		const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
		const html = `<form>
			<img src="/tmp/current.png" alt="current">
			<img src="/tmp/missing.png" alt="missing">
			<img src="toString" alt="proto">
			<svg viewBox="0 0 24 12" aria-label="diagram"><rect width="24" height="12"/></svg>
			<label><input type="radio" name="pick" value="a" checked> A</label>
		</form>`;
		const view = await dom.mount(
			<>
				<UiRequestDialog
					request={{ id: "f-img", method: "form", html, images: { "/tmp/current.png": dataUrl } }}
					onRespond={noop}
				/>
				<ImageViewer />
			</>,
		);

		const imgs = view.queryAll("img.uireq-img");
		expect(imgs).toHaveLength(2);
		expect(imgs[0]?.getAttribute("src")).toBe(dataUrl);
		expect(imgs[0]?.getAttribute("alt")).toBe("current");
		const svgSrc = imgs[1]?.getAttribute("src") ?? "";
		expect(svgSrc.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
		const decodedSvg = decodeURIComponent(svgSrc.slice("data:image/svg+xml;charset=utf-8,".length));
		expect(decodedSvg).toContain('xmlns="http://www.w3.org/2000/svg"');
		expect(decodedSvg).toContain('width="24" height="12"');

		const fallbacks = view.queryAll(".faint").map(el => el.textContent);
		expect(fallbacks).toEqual(["[image: missing]", "[image: proto]"]);

		// Clicking a form image opens the ImageViewer lightbox scoped to the form's figures.
		const prevElement = globalThis.Element;
		const prevImg = globalThis.HTMLImageElement;
		const scope = {
			querySelectorAll: (sel: string) => (sel.includes("img.uireq-img") ? imgs : []),
		};
		for (const img of imgs) {
			Object.defineProperty(img, "src", { value: img.getAttribute("src") ?? "", configurable: true });
			Object.assign(img, {
				closest: (sel: string) => (sel.includes("img.uireq-img") ? img : sel.includes(".uireq") ? scope : null),
			});
		}
		const firstImg = imgs[0]!;
		const ElCtor = firstImg.constructor as typeof Element;
		globalThis.Element = ElCtor;
		globalThis.HTMLImageElement = ElCtor as unknown as typeof HTMLImageElement;
		try {
			await view.act(() => {
				firstImg.dispatchEvent(Object.assign(makeEvent("click"), { button: 0 }));
			});
			expect(view.query(".imgv")).not.toBeNull();
			expect(view.query(".imgv-count")?.textContent).toBe("1 / 2");
			expect(view.query(".imgv-img")?.getAttribute("src")).toBe(dataUrl);
		} finally {
			globalThis.Element = prevElement;
			globalThis.HTMLImageElement = prevImg;
			await view.unmount();
		}
	});
});
