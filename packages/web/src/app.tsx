import type { GitStatus, SessionBackend, SessionStatus } from "@omp-web/protocol";
import { ChevronLeft } from "lucide-react";
import {
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Banners } from "./components/banners";
import { Dock, DockToolbar } from "./components/dock";
import type { SwitchTarget } from "./components/handoff/switch-environment";
import { useHandoffNavigation } from "./components/handoff/use-handoff-navigation";
import { ImageViewer } from "./components/image-viewer";
import { SessionList } from "./components/session-list";
import { SessionView } from "./components/session-view";
import { TerminalNav } from "./components/terminal/terminal-nav";
import { IconButton } from "./components/ui/icon-button";
import { UsageMenu } from "./components/usage-menu";
import { accountsAttention } from "./lib/accounts";
import { listedSessions } from "./lib/handoff";
import {
	findProject,
	isDirectoryRoot,
	loadSelection,
	newSessionTarget,
	resolveSelection,
	type Selection,
	saveSelection,
	startSelection,
} from "./lib/environment";
import {
	type AppRoute,
	type DockRoute,
	type DockTab,
	type FilesRef,
	type MainRoute,
	parseRoute,
	routeHash,
	type SessionRef,
	type TerminalRef,
} from "./lib/route";
import { changeStats, describeBranch } from "./lib/files";
import { FilesApi } from "./lib/files-data";
import { useCloseSeenNotifications } from "./lib/seen-notifications";
import {
	loadBackendPreference,
	loadPermissionModePreference,
	saveBackendPreference,
	startSession,
} from "./lib/new-session";
import { usePresence } from "./lib/use-presence";
import type { AgentCounts } from "./lib/subagents";
import { useWorktreeStatus } from "./lib/use-worktree-status";
import type { DaemonClient } from "./store/daemon-client";
import { terminalsOf } from "./store/terminal-client";

const AccountsPanel = lazy(() => import("./components/accounts-panel").then(m => ({ default: m.AccountsPanel })));
const FilesView = lazy(() => import("./components/files/files-view").then(m => ({ default: m.FilesView })));
const SwitchEnvironment = lazy(() =>
	import("./components/handoff/switch-environment").then(m => ({ default: m.SwitchEnvironment })),
);
const TerminalView = lazy(() => import("./components/terminal/terminal-view").then(m => ({ default: m.TerminalView })));

/**
 * Shows `next`. `replace` rewrites the current history entry (switching a tab inside a view) instead of adding one;
 * rewriting does not fire `hashchange`, so the app is told directly.
 */
function go(next: AppRoute, how: "push" | "replace" = "push"): void {
	const hash = routeHash(next);
	if (how === "push") {
		location.hash = hash;
		return;
	}
	history.replaceState(history.state, "", hash === "" ? location.pathname + location.search : hash);
	window.dispatchEvent(new HashChangeEvent("hashchange"));
}

/** The dock with its target dropped, so it follows the new context (another session's worktree and machine). */
function unpinned(dock: DockRoute | null): DockRoute | null {
	return dock === null || dock.tab === "agents" || dock.tab === "btw" ? dock : { tab: dock.tab, ref: null };
}

const SEEN_ARTIFACTS_KEY = "omp-web.seen-artifacts";
const SEEN_ARTIFACTS_LIMIT = 200;

function loadSeenArtifacts(): Map<string, string> {
	try {
		const raw = localStorage.getItem(SEEN_ARTIFACTS_KEY);
		if (!raw) return new Map();
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return new Map();
		const out = new Map<string, string>();
		for (const item of parsed) {
			if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string") {
				out.set(item[0], item[1]);
			}
		}
		return out;
	} catch {
		return new Map();
	}
}

function saveSeenArtifacts(map: ReadonlyMap<string, string>): void {
	try {
		const entries = [...map.entries()].slice(-SEEN_ARTIFACTS_LIMIT);
		localStorage.setItem(SEEN_ARTIFACTS_KEY, JSON.stringify(entries));
	} catch {
		// storage disabled: seen state lasts for this page only
	}
}

export function App({ client }: { client: DaemonClient }): ReactNode {
	const daemon = useSyncExternalStore(client.subscribe, client.getSnapshot);
	const [route, setRoute] = useState<AppRoute>(() => parseRoute(location.hash));
	// What the user chose; the effective selection is repaired against the machines known now, so a machine list that
	// arrives late (or a project that vanished) never overwrites the stored choice.
	const [stored, setStored] = useState<Selection | null>(() => loadSelection(localStorage));
	const [backend, setBackendState] = useState<SessionBackend>(() => loadBackendPreference(localStorage));
	const setBackend = useCallback((next: SessionBackend): void => {
		setBackendState(next);
		saveBackendPreference(localStorage, next);
	}, []);
	const selection = useMemo(
		() => resolveSelection(daemon.machines, stored, daemon.hello?.machine ?? null),
		[daemon.machines, daemon.hello, stored],
	);
	const selected = route.main?.kind === "session" ? route.main.ref : null;
	const [relocation, setRelocation] = useState<{ source: SessionRef; target: Selection } | null>(null);
	const { dock } = route;

	usePresence(client, selected);
	const [dialog, setDialog] = useState<SwitchTarget | null>(null);
	const confirmedHere = useRef(new Set<string>());
	const closeDialog = useCallback((): void => setDialog(null), []);
	const openHandoff = useCallback((id: string): void => setDialog({ kind: "handoff", id }), []);
	useHandoffNavigation(
		daemon.handoffs,
		confirmedHere.current,
		useCallback((to: SessionRef): void => {
			setDialog(null);
			go({ main: { kind: "session", ref: to }, dock: unpinned(parseRoute(location.hash).dock) });
		}, []),
	);

	useEffect(() => {
		const onHash = (): void => setRoute(parseRoute(location.hash));
		window.addEventListener("hashchange", onHash);
		return () => window.removeEventListener("hashchange", onHash);
	}, []);

	// Navigation reads the location rather than `route`: two steps in one event (a tab switch, then a file) must see
	// each other.
	const showMain = useCallback((main: MainRoute): void => {
		const current = parseRoute(location.hash);
		const switching = main?.kind === "session" && current.main?.kind === "session";
		go({ main, dock: switching ? unpinned(current.dock) : current.dock });
	}, []);
	const select = useCallback(
		(ref: SessionRef | null): void => showMain(ref ? { kind: "session", ref } : null),
		[showMain],
	);
	// Closing the Accounts page (its button, or the sidebar key again) returns to the view it was opened from.
	const beforeAccounts = useRef<MainRoute>(null);
	const toggleAccounts = useCallback((): void => {
		const current = parseRoute(location.hash).main;
		if (current?.kind === "accounts") {
			showMain(beforeAccounts.current);
			return;
		}
		beforeAccounts.current = current;
		showMain({ kind: "accounts" });
	}, [showMain]);
	const showDock = useCallback((next: DockRoute | null, how: "push" | "replace" = "push"): void => {
		go({ main: parseRoute(location.hash).main, dock: next }, how);
	}, []);
	const toggleDock = useCallback(
		(tab: DockTab): void => {
			const current = parseRoute(location.hash).dock;
			if (current?.tab === tab || (tab === "files" && current?.tab === "artifacts")) showDock(null);
			else if (tab === "agents" || tab === "btw") showDock({ tab });
			else if (tab === "terminal" || tab === "artifacts") showDock({ tab, ref: null });
			else {
				// Files and Changes are two lists of one worktree: switching keeps the file that is open.
				const keep = current?.tab === "files" || current?.tab === "changes" ? current.ref : null;
				showDock({ tab, ref: keep });
			}
		},
		[showDock],
	);

	const focus = useCallback((next: Selection): void => {
		setStored(next);
		saveSelection(localStorage, next);
		// Without a session the dock follows the selector: another worktree (or machine) opens at its own root.
		const current = parseRoute(location.hash);
		if (current.main?.kind !== "session" && current.dock && "ref" in current.dock) {
			go({ main: current.main, dock: unpinned(current.dock) }, "replace");
		}
	}, []);
	const choose = useCallback(
		(next: Selection): void => {
			focus(next);
			const source = parseRoute(location.hash).main;
			const machine = daemon.machines.find(m => m.id === next.machine);
			const target = startSelection(machine, next, listedSessions(daemon.sessions[next.machine ?? ""] ?? []));
			setRelocation(
				source?.kind === "session" && newSessionTarget(machine, target).ok ? { source: source.ref, target } : null,
			);
		},
		[daemon.machines, daemon.sessions, focus],
	);
	// `/new [omp|agy]` in a session: what the sidebar's "New session" does, at the same place.
	const newSession = async (overrideBackend?: SessionBackend): Promise<string | null> => {
		const machine = daemon.machines.find(m => m.id === selection.machine);
		const start = startSelection(machine, selection, listedSessions(daemon.sessions[selection.machine ?? ""] ?? []));
		const target = newSessionTarget(machine, start);
		if (!machine || !target.ok) return target.ok ? "No machine selected." : target.reason;
		const effective: SessionBackend = overrideBackend ?? (machine.antigravity?.available ? backend : "omp");
		if (effective === "antigravity" && !machine.antigravity?.available) {
			return `Antigravity (agy) is not available on ${machine.name}.`;
		}
		const permMode = effective === "antigravity" ? loadPermissionModePreference(localStorage) : undefined;
		const started = await startSession(client, machine.id, target.cwd, effective, permMode);
		if (!started.ok) return started.error;
		select({ machine: machine.id, id: started.id });
		return null;
	};

	const info = selected ? daemon.sessions[selected.machine]?.find(s => s.id === selected.id) : undefined;
	useCloseSeenNotifications(info?.threadId);

	// The root of the file the open session changed last (its view reports it), tagged with the session it belongs to.
	const [workRoot, setWorkRoot] = useState<{ machine: string; id: string; root: string | null } | null>(null);
	const [latestArtifact, setLatestArtifact] = useState<{ machine: string; id: string; mark: string | null } | null>(
		null,
	);
	const [seenArtifacts, setSeenArtifacts] = useState<Map<string, string>>(loadSeenArtifacts);
	const selectedMachineId = selected?.machine;
	const selectedId = selected?.id;
	const reportWorkRoot = useCallback(
		(root: string | null): void => {
			if (selectedMachineId !== undefined && selectedId !== undefined)
				setWorkRoot({ machine: selectedMachineId, id: selectedId, root });
		},
		[selectedMachineId, selectedId],
	);
	const reportArtifactMark = useCallback(
		(mark: string | null): void => {
			if (selectedMachineId !== undefined && selectedId !== undefined)
				setLatestArtifact({ machine: selectedMachineId, id: selectedId, mark });
		},
		[selectedMachineId, selectedId],
	);
	// What the dock works on: the open session's machine and worktree (when the session is in a registered one), else
	// the environment selector's. The worktree is the one of the session's project where it changed a file last (an
	// agent that made a worktree and works there), else the session's own.
	const workProject =
		selected && info?.projectRoot && workRoot?.machine === selected.machine && workRoot.id === selected.id
			? findProject(
					daemon.machines.find(m => m.id === selected.machine),
					info.projectRoot,
				)
			: undefined;
	const followed =
		workProject && workRoot?.root
			? workRoot.root === workProject.root
				? workProject.root
				: workProject.worktrees.find(w => w.path === workRoot.root)?.path
			: undefined;
	const context: Selection =
		selected && info?.projectRoot && info.worktreeRoot
			? { machine: selected.machine, project: info.projectRoot, worktree: followed ?? info.worktreeRoot }
			: selected
				? { ...selection, machine: selected.machine }
				: selection;
	const contextMachine = daemon.machines.find(m => m.id === context.machine);
	// Locate the open session's artifacts directory (`local://`) when the Artifacts tab is open; re-grants after reconnect.
	type ArtifactLocate =
		| { key: string; status: "loading" }
		| { key: string; status: "ready"; root: string }
		| { key: string; status: "empty"; message: string };
	const [artifactLocate, setArtifactLocate] = useState<ArtifactLocate | null>(null);
	const [artifactRetry, setArtifactRetry] = useState(0);
	const artifactReadyRef = useRef<string | null>(null);
	const selectedMachine = selected ? daemon.machines.find(m => m.id === selected.machine) : undefined;
	const selectedOnline = selectedMachine?.online !== false;
	const selectedLinkId = selectedMachine?.linkId ?? 0;
	const artifactKey = selected ? `${selected.machine}\0${selected.id}\0${selectedLinkId}` : null;
	const isArtifactRoute = dock?.tab === "artifacts";
	const sessionModifiedAt = info?.modifiedAt;
	useEffect(() => {
		if (!isArtifactRoute || !selected || artifactKey === null) return;
		if (!selectedOnline) {
			setArtifactLocate({
				key: artifactKey,
				status: "empty",
				message: `${selectedMachine?.name ?? selected.machine} is offline.`,
			});
			return;
		}
		if (artifactReadyRef.current === artifactKey) return;
		let cancelled = false;
		const api = new FilesApi(client, selected.machine, "");
		setArtifactLocate(prev =>
			prev?.key === artifactKey && prev.status === "ready" ? prev : { key: artifactKey, status: "loading" },
		);
		void api.locate(selected.id, "local://").then(result => {
			if (cancelled) return;
			if (result.ok) {
				artifactReadyRef.current = artifactKey;
				setArtifactLocate({ key: artifactKey, status: "ready", root: result.data.root });
			} else {
				const message =
					result.failure.code === "not_found" ? "No artifacts in this session yet." : result.failure.message;
				setArtifactLocate({ key: artifactKey, status: "empty", message });
			}
		});
		return () => {
			cancelled = true;
			api.close();
		};
	}, [
		isArtifactRoute,
		selected,
		selectedOnline,
		selectedMachine?.name,
		artifactKey,
		artifactRetry,
		sessionModifiedAt,
		client,
	]);

	const currentArtifact = artifactKey !== null && artifactLocate?.key === artifactKey ? artifactLocate : null;
	const artifactRoot =
		isArtifactRoute && selected
			? currentArtifact?.status === "ready"
				? currentArtifact.root
				: dock.ref && dock.ref.machine === selected.machine
					? dock.ref.root
					: ""
			: "";
	const worktreeFilesRef: FilesRef | null =
		dock && (dock.tab === "files" || dock.tab === "changes")
			? (dock.ref ??
				(context.machine && context.worktree
					? { machine: context.machine, root: context.worktree, path: "" }
					: null))
			: null;
	const artifactFilesRef: FilesRef | null =
		isArtifactRoute && selected
			? {
					machine: selected.machine,
					root: artifactRoot,
					path: dock.ref && dock.ref.root === artifactRoot ? dock.ref.path : "",
					...(dock.ref && dock.ref.root === artifactRoot && dock.ref.line !== undefined
						? { line: dock.ref.line }
						: {}),
				}
			: null;
	const sameDir = (a: string | undefined, b: string | undefined): boolean =>
		Boolean(a && b && a.replaceAll("\\", "/").toLowerCase() === b.replaceAll("\\", "/").toLowerCase());
	const viewingArtifacts =
		isArtifactRoute || (Boolean(worktreeFilesRef) && sameDir(worktreeFilesRef?.root, info?.artifactsDir));
	const sessionArtifactKey = selected ? `${selected.machine}\0${selected.id}` : null;
	const sessionArtifactMark =
		selected && latestArtifact?.machine === selected.machine && latestArtifact.id === selected.id
			? latestArtifact.mark
			: null;
	useEffect(() => {
		if (!viewingArtifacts || sessionArtifactKey === null || sessionArtifactMark === null) return;
		setSeenArtifacts(prev => {
			if (prev.get(sessionArtifactKey) === sessionArtifactMark) return prev;
			const next = new Map(prev);
			next.delete(sessionArtifactKey);
			next.set(sessionArtifactKey, sessionArtifactMark);
			saveSeenArtifacts(next);
			return next;
		});
	}, [viewingArtifacts, sessionArtifactKey, sessionArtifactMark]);
	const hasNewArtifact = Boolean(
		sessionArtifactKey !== null &&
		sessionArtifactMark !== null &&
		!viewingArtifacts &&
		seenArtifacts.get(sessionArtifactKey) !== sessionArtifactMark,
	);
	const filesRef: FilesRef | null = isArtifactRoute ? artifactFilesRef : worktreeFilesRef;
	const filesInfo = filesRef ? daemon.machines.find(m => m.id === filesRef.machine) : contextMachine;
	const contextDirectory = isDirectoryRoot(contextMachine, context.worktree);
	const directory = viewingArtifacts
		? contextDirectory
		: isDirectoryRoot(filesInfo, filesRef?.root ?? context.worktree);
	const filesBlocked = "Pick a project and worktree in the sidebar.";
	const hasSelected = selected !== null;
	const hasWorktree = Boolean(context.machine && context.worktree);
	const blocked = useMemo<Partial<Record<DockTab, string>>>(() => {
		const next: Partial<Record<DockTab, string>> = {};
		if (!hasSelected) {
			next.agents = "Open a session to see its sub-agents.";
			next.btw = "Open a session to ask it a side question.";
		}
		if (!hasWorktree) {
			next.files = filesBlocked;
			next.changes = filesBlocked;
		}
		if (directory) next.changes = "Open a Git repository to see changes.";
		return next;
	}, [hasSelected, hasWorktree, directory]);

	// The session's own tabs are drawn by its view (which holds their state), through a portal into this element.
	const [sessionSlot, setSessionSlot] = useState<HTMLElement | null>(null);
	// The Changes button's worktree: the Files view's while it is open (it reports each status it loads), else the
	// context's, polled here.
	const [reported, setReported] = useState<{ machine: string; root: string; status: GitStatus | null } | null>(null);
	const changesTarget =
		worktreeFilesRef && !viewingArtifacts
			? { machine: worktreeFilesRef.machine, root: worktreeFilesRef.root }
			: context.machine && context.worktree
				? { machine: context.machine, root: context.worktree }
				: null;
	const polled = useWorktreeStatus(
		client,
		changesTarget,
		(!worktreeFilesRef || viewingArtifacts) && !directory && !!contextMachine?.online,
	);
	const worktreeStatus = directory
		? null
		: worktreeFilesRef &&
			  !viewingArtifacts &&
			  reported?.machine === worktreeFilesRef.machine &&
			  reported.root === worktreeFilesRef.root
			? reported.status
			: polled;
	const changes = changesTarget && !directory ? changeStats(worktreeStatus) : undefined;
	const filesMachine = worktreeFilesRef?.machine;
	const filesRoot = worktreeFilesRef?.root;
	const reportStatus = useCallback(
		(status: GitStatus | null): void => {
			if (filesMachine !== undefined && filesRoot !== undefined) {
				setReported({ machine: filesMachine, root: filesRoot, status });
			}
		},
		[filesMachine, filesRoot],
	);
	// The Terminal badge counts the running shells of the machine in context (the machine the Terminal tab opens on).
	const terminals = terminalsOf(client);
	const terminalsState = useSyncExternalStore(terminals.subscribe, terminals.getSnapshot);
	const terminalMachine = contextMachine?.id ?? null;
	useEffect(
		() => (terminalMachine === null ? undefined : terminals.watch(terminalMachine)),
		[terminals, terminalMachine],
	);
	const runningTerminals =
		terminalMachine === null
			? 0
			: (terminalsState.machines[terminalMachine]?.terminals.filter(t => t.state === "running").length ?? 0);
	const toolbar = useCallback(
		(agents: AgentCounts = { total: 0, running: 0 }, status: SessionStatus | null = null): ReactNode => {
			// The open session's provider: its live status once loaded, else the session list's last known model.
			const backend = status?.backend ?? info?.backend;
			const provider =
				backend === "antigravity" ? "antigravity" : ((status?.model ?? info?.model)?.split("/")[0] ?? null);
			return (
				<>
					<UsageMenu
						client={client}
						auth={daemon.auth}
						machines={daemon.machines}
						provider={provider}
						pin={status?.pins?.find(p => p.provider === provider)?.hash ?? null}
						onSeeAll={() => {
							if (parseRoute(location.hash).main?.kind !== "accounts") toggleAccounts();
						}}
					/>
					<DockToolbar
						open={dock?.tab ?? null}
						onToggle={toggleDock}
						blocked={blocked}
						agents={agents}
						terminals={runningTerminals}
						changes={changes}
						branch={worktreeStatus ? describeBranch(worktreeStatus.branch) : undefined}
						artifactDot={hasNewArtifact}
					/>
				</>
			);
		},
		[
			client,
			daemon.auth,
			daemon.machines,
			info?.backend,
			info?.model,
			toggleAccounts,
			dock?.tab,
			toggleDock,
			blocked,
			runningTerminals,
			changes,
			worktreeStatus,
			hasNewArtifact,
		],
	);

	const machine = daemon.machines.find(m => m.id === (selected?.machine ?? context.machine));
	const terminalRef: TerminalRef | null = dock?.tab === "terminal" ? dock.ref : null;

	const dockBody = (): ReactNode => {
		if (!dock) return null;
		if (dock.tab === "agents" || dock.tab === "btw") {
			return selected ? (
				<div key={dock.tab} className={`dock-${dock.tab}`} ref={setSessionSlot} />
			) : (
				<div className="dock-empty">{blocked[dock.tab]}</div>
			);
		}
		if (dock.tab === "terminal") {
			return terminalRef ? (
				<Suspense fallback={<div className="dock-empty">Loading terminal…</div>}>
					<TerminalView
						key={`${terminalRef.machine}/${terminalRef.id}`}
						terminals={terminals}
						machine={terminalRef.machine}
						machineInfo={daemon.machines.find(m => m.id === terminalRef.machine)}
						terminalId={terminalRef.id}
						selection={context}
						onSelect={id =>
							showDock({ tab: "terminal", ref: id === null ? null : { machine: terminalRef.machine, id } })
						}
					/>
				</Suspense>
			) : contextMachine ? (
				<TerminalNav
					terminals={terminals}
					machine={contextMachine}
					selection={context}
					selected={null}
					onOpen={ref => showDock({ tab: "terminal", ref })}
				/>
			) : (
				<div className="dock-empty">Pick a machine in the sidebar.</div>
			);
		}
		if (isArtifactRoute && !selected) return <div className="dock-empty">Open a session to see its artifacts.</div>;
		if (!filesRef) return <div className="dock-empty">{filesBlocked}</div>;
		if (dock.tab === "changes" && directory) return <div className="dock-empty">{blocked.changes}</div>;
		return (
			<Suspense fallback={<div className="dock-empty">Loading files…</div>}>
				<FilesView
					key={`${filesRef.machine}\0${filesRef.root || "artifacts-empty"}`}
					client={client}
					machine={filesRef.machine}
					machineInfo={filesInfo}
					root={filesRef.root}
					path={filesRef.path}
					line={filesRef.line}
					diff={filesRef.diff}
					tab={viewingArtifacts ? "artifacts" : dock.tab === "changes" ? "changes" : "tree"}
					onTab={tab => {
						if (tab === "artifacts") showDock({ tab: "artifacts", ref: null }, "replace");
						else if (tab === "changes")
							showDock({ tab: "changes", ref: viewingArtifacts ? null : worktreeFilesRef }, "replace");
						else showDock({ tab: "files", ref: viewingArtifacts ? null : worktreeFilesRef }, "replace");
					}}
					onStatus={reportStatus}
					filesDisabled={hasWorktree ? undefined : filesBlocked}
					changesDisabled={
						!hasWorktree ? filesBlocked : contextDirectory ? "Open a Git repository to see changes." : undefined
					}
					artifactsDisabled={hasSelected ? undefined : "Open a session to see its artifacts."}
					artifactDot={hasNewArtifact}
					changesSummary={viewingArtifacts ? changes : undefined}
					emptyState={
						isArtifactRoute && artifactRoot === ""
							? currentArtifact?.status === "empty"
								? { message: currentArtifact.message }
								: { loading: true, message: "Loading session artifacts…" }
							: undefined
					}
					onRefreshEmpty={isArtifactRoute ? () => setArtifactRetry(n => n + 1) : undefined}
					onNavigate={(ref, how) => {
						const currentTab = parseRoute(location.hash).dock?.tab;
						const tab = currentTab === "changes" ? "changes" : currentTab === "artifacts" ? "artifacts" : "files";
						showDock({ tab, ref }, how);
					}}
				/>
			</Suspense>
		);
	};

	const appClass = ["app", (route.main || dock) && "app--session", dock && "app--dock"].filter(Boolean).join(" ");

	return (
		<div className={appClass}>
			<SessionList
				client={client}
				machines={daemon.machines}
				sessions={daemon.sessions}
				selection={selection}
				selected={selected}
				onSelection={choose}
				onSelect={select}
				accounts={{
					open: route.main?.kind === "accounts",
					attention: accountsAttention(daemon.auth.broker, daemon.machines),
					onToggle: toggleAccounts,
				}}
				onOpenHandoff={openHandoff}
				backend={backend}
			/>
			<main className="app-main">
				<Banners phase={daemon.phase} machine={machine} />
				{selected ? (
					<SessionView
						key={`${selected.machine}/${selected.id}`}
						client={client}
						machine={selected.machine}
						machineInfo={daemon.machines.find(m => m.id === selected.machine)}
						sessionId={selected.id}
						info={info}
						onOpen={id => select({ machine: selected.machine, id })}
						onShowList={() => go({ main: null, dock: null })}
						handoffs={daemon.handoffs}
						onSwitch={() =>
							setDialog({
								kind: "plan",
								machine: selected.machine,
								sessionId: selected.id,
								title: info?.title ?? info?.preview,
							})
						}
						onOpenHandoff={openHandoff}
						onNewSession={newSession}
						onShowDock={tab => showDock({ tab })}
						machineSessions={listedSessions(daemon.sessions[selected.machine] ?? [])}
						relocationTarget={
							relocation?.source.machine === selected.machine && relocation.source.id === selected.id
								? relocation.target
								: null
						}
						onRelocate={next => {
							const targetMachine = next.target.machine!;
							client.store(targetMachine, next.id).setDraft(next.draft, next.attachments);
							// The sidebar follows a focused project there so the list shows the new session; "All projects"
							// already lists it and stays as it is.
							if (selection.project !== "") focus(next.target);
							setBackend(next.backend);
							setRelocation(null);
							select({ machine: targetMachine, id: next.id });
						}}
						dockSlot={
							sessionSlot && (dock?.tab === "agents" || dock?.tab === "btw")
								? { tab: dock.tab, element: sessionSlot }
								: null
						}
						toolbar={toolbar}
						onWorkRoot={reportWorkRoot}
						onArtifactMark={reportArtifactMark}
					/>
				) : (
					<>
						<header className="app-bar">
							{route.main?.kind === "accounts" && (
								<IconButton
									icon={ChevronLeft}
									label="Back"
									className="session-back app-bar-back"
									onClick={toggleAccounts}
								/>
							)}
							{toolbar()}
						</header>
						{route.main?.kind === "accounts" ? (
							<Suspense fallback={<div className="app-empty">Loading accounts…</div>}>
								<AccountsPanel
									client={client}
									auth={daemon.auth}
									machines={daemon.machines}
									onClose={toggleAccounts}
								/>
							</Suspense>
						) : (
							<h1 className="app-empty" style={{ fontSize: "var(--fs-base)", fontWeight: 500 }}>
								Create or pick a session from the list.
							</h1>
						)}
					</>
				)}
			</main>
			{dock && (
				<Dock tab={dock.tab} onClose={() => showDock(null)}>
					{dockBody()}
				</Dock>
			)}
			{dialog && (
				<Suspense fallback={null}>
					<SwitchEnvironment
						client={client}
						machines={daemon.machines}
						handoffs={daemon.handoffs}
						target={dialog}
						onClose={closeDialog}
						confirmedHere={confirmedHere.current}
					/>
				</Suspense>
			)}
			<ImageViewer />
		</div>
	);
}
