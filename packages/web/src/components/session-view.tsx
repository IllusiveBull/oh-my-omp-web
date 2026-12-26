import { Transcript } from "@oh-my-pi/collab-web/src/components/transcript/Transcript";
import { ArrowDown, LoaderCircle } from "lucide-react";
import {
	defaultCapabilities,
	type Ack,
	type BashRunWire,
	type GatewaySessionInfo,
	type HandoffWire,
	type ImageWire,
	type MachineSummary,
	type PermissionMode,
	type QueueRemoveResult,
	type SessionBackend,
	type SessionOptions,
	type SessionStatus,
	type SlashCommandWire,
	type UiResponseBody,
} from "@omp-web/protocol";
import {
	lazy,
	type ReactNode,
	Suspense,
	type UIEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { ackedSessionId } from "../lib/ack";
import { stripAnsi } from "../lib/ansi";
import { basename, findProject, type Selection, withWorktree, worktreeName } from "../lib/environment";
import { appendDraft } from "../lib/attention";
import { backgroundCalls, type BackgroundView } from "../lib/background-calls";
import { presentAssistantMessage, presentEntries } from "../lib/custom-messages";
import { type DraftAttachments, restoreMessage } from "../lib/draft-attachments";
import { FilesApi } from "../lib/files-data";
import {
	editKey,
	editedLines,
	latestArtifactMark,
	latestChangedPath,
	resolveToolPath,
	rootsOfMachine,
} from "../lib/files-links";
import { type AgentCounts, countRunningAgents } from "../lib/subagents";
import { switchAvailability, visibleHandoff } from "../lib/handoff";
import { loadPermissionModePreference, savePermissionModePreference } from "../lib/new-session";
import { loadOutputOnly, outputEntries, outputExtent, outputMessage, saveOutputOnly } from "../lib/output-only";
import { toasts } from "../lib/toasts";
import { useModelRoles } from "../lib/use-model-roles";
import { useOmpTheme } from "../lib/use-omp-theme";
import { useReadReport } from "../lib/use-read-report";
import { commandPanel, type PanelSpec } from "../lib/command-panels";
import { parseShellCommand, type ShellCommand, shellDraftOf } from "../lib/shell-command";
import { goalCommand, lastAssistantText, parseWebCommand, withWebCommands } from "../lib/web-commands";
import type { ClientRequest, DaemonClient } from "../store/daemon-client";
import { AgentsPanel } from "./agents-panel";
import { AttentionBar } from "./attention-bar";
import { ProjectPicker, WorktreePicker } from "./project-picker";
import { BtwPanel } from "./btw-panel";
import { Composer } from "./composer";
import { ExtensionWidgets } from "./extension-widgets";
import type { FormDraft } from "./form-request";
import { useToolPathLinks } from "./files/tool-links";
import { useMarkdownImages } from "./markdown-images";
import { QueueList } from "./queue-list";
import { ReplicaBanner } from "./replica-banner";
import { SessionHeader } from "./session-header";
import { ShellRun, type ShellRunState } from "./shell-run";
import { Takeover } from "./takeover";
import { NoticeList } from "./notice-list";
import { HandoffChip } from "./handoff/handoff-chip";
import { StatusLine } from "./status-line";
import { HopHistory } from "./handoff/hop-history";
import { MovedBanner } from "./handoff/moved-banner";
import { TodoPanel } from "./todo-panel";
import { useTranscriptTail } from "./transcript-follow";
import { SummaryDialog, type TranscriptSummary, useTranscriptSummaries } from "./transcript-summaries";
import { useTranscriptTimes } from "./transcript-times";
import { UiRequestDialog } from "./ui-request";
import { IconButton } from "./ui/icon-button";

const AgentDrawer = lazy(() => import("./agent-drawer").then(m => ({ default: m.AgentDrawer })));
const CommandPanel = lazy(() => import("./command-panel").then(m => ({ default: m.CommandPanel })));
const SettingsPanel = lazy(() => import("./settings-panel").then(m => ({ default: m.SettingsPanel })));
const TreePanel = lazy(() => import("./tree-panel").then(m => ({ default: m.TreePanel })));
const ContextPanel = lazy(() => import("./context-panel").then(m => ({ default: m.ContextPanel })));
const ModelHub = lazy(() => import("./model-hub").then(m => ({ default: m.ModelHub })));

interface Props {
	client: DaemonClient;
	/** Id of the machine the session lives on. */
	machine: string;
	/** That machine as the gateway lists it; undefined until the first `machines` frame. */
	machineInfo: MachineSummary | undefined;
	sessionId: string;
	info: GatewaySessionInfo | undefined;
	/** Navigate to another session of the machine (after a takeover that resolved to a different id). */
	onOpen(sessionId: string): void;
	/** Narrow viewports show the list instead of the session; this leaves the session. */
	onShowList(): void;
	/** Every environment switch the gateway lists. */
	handoffs: readonly HandoffWire[];
	/** Open the "Switch environment" dialog for this session. */
	onSwitch(): void;
	/** Open the dialog of an existing operation (the banner's button). */
	onOpenHandoff(id: string): void;
	/**
	 * Start a session where this chat runs (its machine and worktree) and open it (`/new [omp|agy]`); why it did not
	 * start, else null.
	 */
	onNewSession(backend?: SessionBackend): Promise<string | null>;
	/** Open the dock at one of its tabs. */
	onShowDock(tab: "agents" | "btw" | "changes" | "artifacts"): void;
	/** Leave for the Accounts page (`/login`). */
	onOpenAccounts(): void;
	/** The dock's Agents or BTW tab while it is open: the element this view draws that tab into. */
	dockSlot: { tab: "agents" | "btw"; element: HTMLElement } | null;
	/**
	 * The dock's toolbar for the header, given the session's sub-agents (how many, how many still running) and its
	 * status (the usage pill shows the account its model draws on).
	 */
	toolbar(agents: AgentCounts, status: SessionStatus | null): ReactNode;
	/**
	 * The registered root (project root or worktree) holding the file the session changed last; null before any change
	 * or when that file lies in none. The dock follows it, so a session that moved to a worktree shows that worktree.
	 */
	onWorkRoot?(root: string | null): void;
	/** Stable marker of the newest artifact written in this session (null when none), for the Files/Artifacts dot. */
	onArtifactMark?(mark: string | null): void;
	/** The machine's listed sessions (the project menu offers the directories of those outside every project). */
	machineSessions: readonly GatewaySessionInfo[];
	/**
	 * This session, still without a message, was replaced (from its status line) by one started in another environment
	 * or backend (`id`, with the same model and thinking level when the backend stays); `draft` and `attachments` are the
	 * composer's at the moment the new session was ready, to carry over.
	 */
	onRelocate(next: {
		id: string;
		target: Selection;
		draft: string;
		attachments: DraftAttachments;
		backend: SessionBackend;
	}): void;
}

/** `/compact`, `/commit`, … answer when they are done; the daemon gives up after 10 min. */
const COMMAND_TIMEOUT_MS = 620_000;
/** A `!` command runs until it ends or is stopped. */
const SHELL_TIMEOUT_MS = 24 * 3_600_000;

/** Commands whose window is a view of this app rather than a {@link commandPanel}. */
const OWN_WINDOWS: Record<string, true> = {
	model: true,
	modelpreset: true,
	context: true,
	settings: true,
	agents: true,
	tree: true,
	branch: true,
	login: true,
	git: true,
	local: true,
	resume: true,
	move: true,
};
type OpenWindow =
	| { kind: "command"; spec: PanelSpec }
	| { kind: "settings"; tab?: string }
	| { kind: "tree"; usersOnly: boolean };

const NO_TOOLS: BackgroundView["activeTools"] = new Map();

/** Within this distance of the top of the transcript, the page of entries before it is read. */
const EARLIER_TRIGGER_PX = 80;

export function SessionView({
	client,
	machine,
	machineInfo,
	sessionId,
	info,
	handoffs,
	onOpen,
	onShowList,
	onSwitch,
	onOpenHandoff,
	dockSlot,
	toolbar,
	onNewSession,
	onShowDock,
	onOpenAccounts,
	machineSessions,
	onRelocate,
	onWorkRoot,
	onArtifactMark,
}: Props): ReactNode {
	const store = client.store(machine, sessionId);
	useEffect(() => {
		client.open(machine, sessionId);
		return () => client.release(machine, sessionId);
	}, [client, machine, sessionId]);
	const {
		view,
		draft,
		attachments,
		loading,
		lost,
		retrying,
		attention,
		dismissedNotices,
		replica,
		omitted,
		loadingEarlier,
		earlierError,
	} = useSyncExternalStore(store.subscribe, store.getSnapshot);
	const status = view.status;
	// A running operation's progress goes to the status line; the warnings raised during it stay notices.
	const progress = view.notices.findLast(n => n.op !== undefined && n.level === "info");
	const notices = view.notices.filter(n => !(n.op !== undefined && n.level === "info") && !dismissedNotices.has(n));
	const promptHistory = useMemo(
		() =>
			view.entries.flatMap(entry => {
				const shell = shellDraftOf(entry);
				if (shell !== null) return [shell];
				if (entry.type !== "message" || entry.message.role !== "user") return [];
				const content = entry.message.content;
				const text =
					typeof content === "string"
						? content
						: content
								.filter(part => part.type === "text")
								.map(part => part.text)
								.join("\n");
				return text.trim() ? [text] : [];
			}),
		[view.entries],
	);
	const request = view.uiRequests[0];
	const requestId = request?.id;
	const keepFormDraft = useCallback(
		(draft: FormDraft): void => {
			if (requestId !== undefined) store.formDraft = { requestId, draft };
		},
		[store, requestId],
	);
	// The request whose answer is on its way: a second press of Submit is not another answer.
	const responding = useRef<string | null>(null);
	const respond = (id: string, response: UiResponseBody): void => {
		if (responding.current === id) return;
		responding.current = id;
		void client.request(machine, { t: "ui.response", sessionId, requestId: id, response }).then(ack => {
			if (responding.current === id) responding.current = null;
			if (!ack.ok) toasts.error(ack.error);
		});
	};
	const offline = machineInfo?.online === false;
	const canRetry = machineInfo !== undefined && (!offline || info?.replica !== undefined);
	// Served from the gateway's copy: the machine is offline, so it is read-only and nothing is sent to it.
	const fromReplica = offline && replica !== null;
	// Nothing of the session is loaded, the list says there is a copy, and it has not arrived yet.
	const copyPending = offline && loading && replica === null && info?.replica !== undefined && lost === null;
	useReadReport(client, machine, info, !loading && lost === null && (!offline || fromReplica));
	// Only a session this machine's daemon hosts can be written to (and only while it is reachable); the list tells
	// which one this is (unknown until it arrives). A moved session is history, and one being switched is locked by the
	// operation (the daemon refuses commands).
	const readOnly = offline || info?.access !== "hosted" || info.movedTo !== undefined || info.handoff !== undefined;
	const backend: SessionBackend = status?.backend ?? info?.backend ?? "omp";
	const caps = useMemo(() => status?.capabilities ?? defaultCapabilities(backend), [status?.capabilities, backend]);
	const handoff = visibleHandoff(handoffs, info?.threadId);
	const switchAction = switchAvailability(info, handoffs, machineInfo);
	// omp reports sub-agents to the daemon only while a client watches them: a hosted session on screen does, so the
	// Agents badge counts them with the list closed.
	const agentsWatched = !readOnly && caps.subagents;
	const canShell = backend === "omp";
	const [modelsOpen, setModelsOpen] = useState(false);
	const [contextAnchor, setContextAnchor] = useState<HTMLButtonElement | null>(null);
	// The roles behind the status line's toggles (seeded from cache across session switches; refreshed on hub close).
	const { roles, reload: loadRoles } = useModelRoles(
		client,
		machine,
		sessionId,
		status?.cwd ?? info?.cwd,
		!readOnly && caps.roles,
	);
	// The machine's omp theme colours, for the status line and the hub (kept when the machine goes offline).
	const themeVars = useOmpTheme(client, machine, offline);
	const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
	const subagent = selectedAgent === null ? undefined : view.subagents.get(selectedAgent);
	// Paths printed by tool cards open in the Files view when they lie inside a registered worktree of this machine.
	const transcriptRef = useRef<HTMLDivElement>(null);
	const rootsKey = rootsOfMachine(machineInfo).join("\n");
	const toolPaths = useMemo(
		() => ({
			roots: rootsKey === "" ? [] : rootsKey.split("\n"),
			cwd: info?.cwd ?? "",
			preferredRoot: info?.worktreeRoot,
		}),
		[rootsKey, info?.cwd, info?.worktreeRoot],
	);
	// Where the session's edits landed; read at click time through a ref so that a new entry does not rebuild the listeners.
	const edited = useRef(new Map<string, number>());
	edited.current = useMemo(() => editedLines(view.entries, toolPaths), [view.entries, toolPaths]);
	const changedPath = useMemo(() => latestChangedPath(view.entries), [view.entries]);
	const workRoot = useMemo(
		() => (changedPath === null ? null : (resolveToolPath(changedPath, toolPaths)?.root ?? null)),
		[changedPath, toolPaths],
	);
	useEffect(() => onWorkRoot?.(workRoot), [onWorkRoot, workRoot]);
	const artifactMark = useMemo(
		() => latestArtifactMark(view.entries, info?.artifactsDir),
		[view.entries, info?.artifactsDir],
	);
	useEffect(() => onArtifactMark?.(artifactMark), [onArtifactMark, artifactMark]);
	// A worktree the agent created mid-session is unknown until the machine lists `git worktree list` again: a change
	// outside every root, or in a project root (a worktree nested in it), asks once per directory.
	const rescanned = useRef(new Set<string>());
	const projectRoots = useMemo(() => new Set(machineInfo?.projects.map(p => p.root)), [machineInfo?.projects]);
	useEffect(() => {
		if (readOnly || changedPath === null || (workRoot !== null && !projectRoots.has(workRoot))) return;
		const dir = changedPath.replace(/[\\/][^\\/]*$/, "");
		if (rescanned.current.has(dir)) return;
		rescanned.current.add(dir);
		void client.request(machine, { t: "project.list" }).catch(() => {});
	}, [readOnly, changedPath, workRoot, projectRoots, client, machine]);
	const toolLinks = useMemo(
		() => ({
			machine,
			...toolPaths,
			artifactsRoot: info?.artifactsDir,
			editedLine: (root: string, path: string) => edited.current.get(editKey(root, path)),
			// omp's own URLs (`local://`, `agent://`, …) and session artifacts: the machine finds the file as the session would.
			locate: async (url: string) => {
				const result = await new FilesApi(client, machine, "").locate(sessionId, url);
				return result.ok ? result.data : { error: result.failure.message };
			},
		}),
		[machine, toolPaths, info?.artifactsDir, client, sessionId],
	);
	// The gateway's phase counts omp's pending background work, which keeps a job's card running while the session idles.
	const background = useMemo(
		() => backgroundCalls(view.entries, view.activeTools, view.working || info?.phase === "working"),
		[view.entries, view.activeTools, view.working, info?.phase],
	);
	const [outputOnly, setOutputOnly] = useState(loadOutputOnly);
	const toggleOutputOnly = useCallback((): void => {
		saveOutputOnly(!outputOnly);
		setOutputOnly(!outputOnly);
	}, [outputOnly]);
	const shownEntries = useMemo(
		() => presentEntries(outputOnly ? outputEntries(view.entries) : background.entries),
		[outputOnly, view.entries, background.entries],
	);
	const shownStream = useMemo(() => {
		const stream = view.stream && outputOnly ? outputMessage(view.stream) : view.stream;
		return stream ? presentAssistantMessage(stream) : null;
	}, [outputOnly, view.stream]);
	useToolPathLinks(transcriptRef, toolLinks);
	useMarkdownImages(transcriptRef, client, machine, sessionId);
	useTranscriptTimes(transcriptRef, shownEntries);
	const [summary, setSummary] = useState<TranscriptSummary | null>(null);
	const closeSummary = useCallback((): void => setSummary(null), []);
	useTranscriptSummaries(transcriptRef, shownEntries, setSummary);
	// Entries read from before the tail are not news: count everything the transcript has, read or not.
	// Hidden activity is not news either.
	const extent = useMemo(
		() => (outputOnly ? outputExtent(view.entries) : view.entries.length),
		[outputOnly, view.entries],
	);
	const tail = useTranscriptTail(transcriptRef, omitted + extent + (shownStream ? 1 : 0));
	// A long transcript arrives tail first; reaching the top of everything shown (upstream reveals its own hidden rows
	// first) reads the page before it, which lands above what the reader looks at: that stays in place (its distance
	// from the bottom).
	const earlierAnchor = useRef<number | null>(null);
	const loadEarlier = useCallback((): void => {
		const state = store.getSnapshot();
		if (state.omitted === 0 || state.loadingEarlier) return;
		const scroller = transcriptRef.current?.querySelector(".tr-root");
		earlierAnchor.current = scroller ? scroller.scrollHeight - scroller.scrollTop : null;
		void client.loadEarlier(machine, sessionId);
	}, [store, client, machine, sessionId]);
	useLayoutEffect(() => {
		const distance = earlierAnchor.current;
		if (distance === null || loadingEarlier) return;
		earlierAnchor.current = null;
		const scroller = transcriptRef.current?.querySelector(".tr-root");
		if (scroller) scroller.scrollTop = scroller.scrollHeight - distance;
	}, [view.entries, loadingEarlier]);
	// A tail too short to scroll gives the reader no top to reach.
	useEffect(() => {
		const scroller = transcriptRef.current?.querySelector(".tr-root");
		if (omitted > 0 && earlierError === null && scroller && scroller.scrollHeight <= scroller.clientHeight) {
			loadEarlier();
		}
	}, [omitted, earlierError, shownEntries, loadEarlier]);
	const onTranscriptScroll = (event: UIEvent<HTMLDivElement>): void => {
		const target = event.target as Element;
		if (omitted === 0 || earlierError !== null) return;
		if (!target.classList.contains("tr-root") || target.scrollTop > EARLIER_TRIGGER_PX) return;
		if (target.querySelector(".tr-earlier") === null) loadEarlier();
	};

	// An extension's title replaces the tab title while this session is shown.
	useEffect(() => {
		if (!view.title) return;
		const previous = document.title;
		document.title = stripAnsi(view.title);
		return () => {
			document.title = previous;
		};
	}, [view.title]);

	// The client re-announces the watch after reconnects.
	useEffect(() => {
		if (!agentsWatched) return;
		client.setAgentsWatched(machine, sessionId, true);
		return () => client.setAgentsWatched(machine, sessionId, false);
	}, [client, machine, sessionId, agentsWatched]);

	// The selected agent can vanish (daemon restart, panel list rebuilt): drop the stale selection.
	useEffect(() => {
		if (selectedAgent !== null && !view.subagents.has(selectedAgent)) setSelectedAgent(null);
	}, [selectedAgent, view.subagents]);
	// The drawer belongs to the Agents list: leaving the list (the phone's back gesture) closes it too.
	const agentsShown = dockSlot?.tab === "agents";
	useEffect(() => {
		if (!agentsShown) setSelectedAgent(null);
	}, [agentsShown]);

	const closeDrawer = useCallback((): void => setSelectedAgent(null), []);
	const loadModels = useCallback(async (): Promise<string[]> => {
		const ack = await client.request(machine, { t: "session.options", sessionId });
		if (!ack.ok) throw new Error(ack.error);
		return (ack.data as SessionOptions).models.map(m => `${m.provider}/${m.id}`);
	}, [client, machine, sessionId]);
	const openModels = useCallback((): void => setModelsOpen(true), []);
	const openContext = useCallback((anchor: HTMLButtonElement): void => {
		setContextAnchor(current => (current === anchor ? null : anchor));
	}, []);
	const closeContext = useCallback((): void => setContextAnchor(null), []);
	const runCommand = useCallback(
		(message: string) => client.request(machine, { t: "prompt", sessionId, message }),
		[client, machine, sessionId],
	);
	// Pending move of a fresh session (starting a new agent process takes seconds), by the move generation that started it.
	const [switching, setSwitching] = useState<
		| { generation: number; kind: "backend"; to: SessionBackend }
		| { generation: number; kind: "project"; name: string }
		| { generation: number; kind: "worktree"; name: string }
		| null
	>(null);
	// Only the latest move counts: each move, each submission from the composer, and leaving this session start a new
	// generation, and a create that finishes under an older one closes what it made instead of moving there.
	const moveGeneration = useRef(0);
	const cancelMove = useCallback((): void => {
		moveGeneration.current++;
		setSwitching(null);
	}, []);
	useEffect(() => cancelMove, [cancelMove, machine, sessionId]);
	// omp builtins that need its terminal UI (RPC mode refuses them) run here instead: `/new` and `/fork` open another
	// session, as the terminal does; a session command of the same name (an extension's) still goes to omp.
	const commands = useMemo(() => withWebCommands(view.commands, caps), [view.commands, caps]);
	const [openWindow, setOpenWindow] = useState<OpenWindow | null>(null);
	const closeWindow = useCallback((): void => setOpenWindow(null), []);
	const goal = status?.goal;
	const looping = status?.loop !== undefined;
	const switchable = switchAction.ok;
	const hasPanel = useCallback(
		(command: SlashCommandWire): boolean => {
			if (command.source !== "builtin") return false;
			// `/loop` alone turns a running loop off.
			if (command.name === "loop" && looping) return false;
			if (command.name === "move") return switchable;
			return OWN_WINDOWS[command.name] === true || commandPanel(command, goal) !== null;
		},
		[goal, looping, switchable],
	);
	const openPanel = useCallback(
		(name: string): void => {
			switch (name) {
				case "model":
				case "modelpreset":
					return openModels();
				case "context": {
					// It hangs from the status line's context segment.
					const anchor = document.querySelector<HTMLButtonElement>("button.status-context");
					if (anchor) return setContextAnchor(anchor);
					break;
				}
				case "settings":
					return setOpenWindow({ kind: "settings" });
				case "agents":
					return setOpenWindow({ kind: "settings", tab: "tasks" });
				case "tree":
				case "branch":
					return setOpenWindow({ kind: "tree", usersOnly: name === "branch" });
				case "login":
					return onOpenAccounts();
				case "git":
					return onShowDock("changes");
				case "local":
					return onShowDock("artifacts");
				case "resume":
					return onShowList();
				case "move":
					return onSwitch();
			}
			const command = commands.find(c => c.name === name);
			const spec = command && commandPanel(command, goal);
			if (spec) setOpenWindow({ kind: "command", spec });
		},
		[commands, goal, openModels, onOpenAccounts, onShowDock, onShowList, onSwitch],
	);
	const [shellRun, setShellRun] = useState<ShellRunState | null>(null);
	const startShell = useCallback(
		(shell: ShellCommand): void => {
			setShellRun({ ...shell, running: true });
			void client.request(machine, { t: "session.bash", sessionId, ...shell }, SHELL_TIMEOUT_MS).then(ack => {
				if (!ack.ok) return setShellRun({ ...shell, running: false, error: ack.error });
				const { pendingOutput } = ack.data as BashRunWire;
				setShellRun(pendingOutput === undefined ? null : { ...shell, running: false, output: pendingOutput });
			});
		},
		[client, machine, sessionId],
	);
	// What ran during a turn is in the transcript once the turn ended.
	useEffect(() => {
		if (!view.working) setShellRun(run => (run?.output === undefined ? run : null));
	}, [view.working]);
	const local = useCallback(
		(deliver: (message: string, images?: ImageWire[]) => Promise<Ack>) =>
			async (message: string, images?: ImageWire[]): Promise<Ack> => {
				// Whatever is sent goes to this session, which then stays: a move still starting is dropped.
				cancelMove();
				const done: Ack = { t: "ack", reqId: "", ok: true };
				const failed = (error: string): Ack => ({ t: "ack", reqId: "", ok: false, error });
				const shell = canShell ? parseShellCommand(message) : null;
				if (shell) {
					if (shell.command === "") return failed("type a command after !");
					if (shellRun?.running) return failed("a shell command is already running: stop it first");
					startShell(shell);
					return done;
				}
				const word = /^\/(\S+)$/.exec(message.trim())?.[1];
				const bare = word && commands.find(c => c.name === word || c.aliases?.includes(word));
				if (bare && hasPanel(bare)) {
					openPanel(bare.name);
					return done;
				}
				const command = parseWebCommand(message, view.commands, caps);
				if (!command) return deliver(message, images);
				switch (command.name) {
					case "new": {
						const arg = command.args.trim().toLowerCase();
						const requested: SessionBackend | undefined =
							arg === "agy" || arg === "antigravity" ? "antigravity" : arg === "omp" ? "omp" : undefined;
						if (arg !== "" && requested === undefined) {
							return failed("usage: /new [omp|agy]");
						}
						const error = await onNewSession(requested);
						return error === null ? done : failed(error);
					}
					case "fork": {
						const ack = await client.request(machine, { t: "session.fork", sessionId });
						if (!ack.ok) return ack;
						const forked = ackedSessionId(ack.data);
						if (forked === null) return failed("the daemon did not report the forked session");
						onOpen(forked);
						return ack;
					}
					case "btw": {
						onShowDock("btw");
						if (command.args === "") return done;
						return client.request(machine, { t: "session.btw", sessionId, question: command.args });
					}
					case "queue":
						if (command.args === "") return failed("/queue needs a message");
						return client.request(machine, { t: "follow_up", sessionId, message: command.args });
					case "copy": {
						const reply = lastAssistantText(view.entries);
						if (reply === null) return failed("no assistant reply to copy");
						// `navigator.clipboard` does not exist outside secure contexts (the daemon may be served over plain http).
						if (!navigator.clipboard) return failed("the clipboard is unavailable (not a secure context)");
						try {
							await navigator.clipboard.writeText(reply);
							return done;
						} catch (error) {
							return failed(`could not copy: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
					case "hub":
						onShowDock("agents");
						return done;
					case "goal": {
						const goal = goalCommand(command.args, status?.goal);
						if ("error" in goal) return failed(goal.error);
						if (goal.op === "show") return done;
						return client.request(machine, { t: "session.goal", sessionId, ...goal });
					}
					case "loop":
						return client.request(machine, { t: "session.loop", sessionId, args: command.args });
					case "settings":
					case "agents":
					case "extensions":
					case "tree":
					case "branch":
					case "clear":
					case "hotkeys":
					case "login":
					case "git":
					case "local":
					case "resume":
					case "delete":
						// They take no arguments here: without any, their window opened above.
						return failed(`/${command.name} takes no argument in omp-web`);
					case "exit": {
						const ack = await client.request(machine, { t: "session.close", sessionId });
						if (ack.ok) onShowList();
						return ack;
					}
				}
			},
		[
			client,
			machine,
			sessionId,
			view.commands,
			view.entries,
			caps,
			status?.goal,
			commands,
			canShell,
			shellRun?.running,
			startShell,
			hasPanel,
			openPanel,
			cancelMove,
			onNewSession,
			onOpen,
			onShowDock,
			onShowList,
		],
	);
	const hosted = !readOnly && !loading;
	// Until its first message a session can still move to another project or worktree (as a new session there: omp's
	// directory is fixed for a process). The status line offers it in place of the directory.
	const fresh = hosted && !view.working && omitted === 0 && !view.entries.some(e => e.type === "message");
	const here: Selection = { machine, project: info?.projectRoot ?? "", worktree: info?.worktreeRoot ?? "" };
	// Read when a move's new session is ready: the session may have stopped being hosted while it started.
	const writable = useRef(!readOnly);
	writable.current = !readOnly;
	/** The status line's goal and loop actions, and commands run from their window. */
	const modeAction = (message: ClientRequest): void => {
		void client.request(machine, message, COMMAND_TIMEOUT_MS).then(ack => {
			if (!ack.ok) toasts.error(ack.error);
			else if (message.t === "session.delete") onShowList();
		});
	};
	const relocate = async (target: Selection, nextBackend: SessionBackend = backend): Promise<void> => {
		const generation = ++moveGeneration.current;
		const samePlace = target.machine === machine && target.worktree === here.worktree;
		const sameBackend = nextBackend === backend;
		if (!fresh || !target.machine || target.worktree === "" || (samePlace && sameBackend)) return;
		if (!sameBackend) {
			setSwitching({ generation, kind: "backend", to: nextBackend });
		} else if (target.machine !== machine || target.project !== here.project) {
			const name =
				(target.machine === machine ? findProject(machineInfo, target.project)?.name : undefined) ??
				basename(target.project || target.worktree);
			setSwitching({ generation, kind: "project", name });
		} else {
			const wt = findProject(machineInfo, target.project)?.worktrees.find(w => w.path === target.worktree);
			const name = wt ? worktreeName(wt) : basename(target.worktree);
			setSwitching({ generation, kind: "worktree", name });
		}
		const model =
			sameBackend && status?.model
				? status.thinkingLevel
					? `${status.model}:${status.thinkingLevel}`
					: status.model
				: undefined;
		const permMode =
			nextBackend === "antigravity"
				? (status?.permissionMode ??
					loadPermissionModePreference(typeof localStorage === "undefined" ? undefined : localStorage))
				: undefined;
		const created = await client
			.request(target.machine, {
				t: "session.create",
				cwd: target.worktree,
				...(model ? { model } : {}),
				...(nextBackend !== "omp" ? { backend: nextBackend } : {}),
				...(permMode ? { permissionMode: permMode } : {}),
			})
			.finally(() => setSwitching(s => (s?.generation === generation ? null : s)));
		const id = created.ok ? ackedSessionId(created.data) : null;
		// What the composer and the transcript hold now, not when the move started: typing went on meanwhile, and the
		// session may have got a message (from another client) or started working.
		const now = store.getSnapshot();
		const stillFresh =
			writable.current &&
			!now.loading &&
			!now.view.working &&
			now.omitted === 0 &&
			!now.view.entries.some(e => e.type === "message");
		if (generation !== moveGeneration.current || (id !== null && !stillFresh)) {
			if (id !== null) void client.request(target.machine, { t: "session.close", sessionId: id });
			return;
		}
		if (id === null) {
			toasts.error(created.ok ? "the daemon did not report the new session" : created.error);
			return;
		}
		// The empty session here is not needed any more.
		void client.request(machine, { t: "session.close", sessionId });
		onRelocate({ id, target, draft: now.draft, attachments: now.attachments, backend: nextBackend });
	};
	const closeModels = useCallback((): void => {
		setModelsOpen(false);
		loadRoles();
	}, [loadRoles]);
	// The role picked last, per session: roles sharing a selector are otherwise indistinguishable in the session state.
	const [picked, setPicked] = useState<{ sessionId: string; role: string } | null>(null);
	const pickedRole = picked?.sessionId === sessionId ? picked.role : undefined;
	const switchRole = useCallback(
		(role: string): void => {
			setPicked({ sessionId, role });
			void runCommand(`/switch @${role}`);
		},
		[runCommand, sessionId],
	);
	const withImages = useCallback((images: ImageWire[] | undefined) => (images ? { images } : {}), []);
	const sendPrompt = useCallback(
		async (message: string, images?: ImageWire[]) => {
			const ack = await client.request(machine, { t: "prompt", sessionId, message, ...withImages(images) });
			if (ack.ok && caps.roles && /^\s*\/modelpreset\s+(switch|clear|save|delete)\b/.test(message)) loadRoles();
			return ack;
		},
		[client, machine, sessionId, withImages, caps.roles, loadRoles],
	);
	const sendSteer = useCallback(
		(message: string, images?: ImageWire[]) =>
			client.request(machine, { t: "steer", sessionId, message, ...withImages(images) }),
		[client, machine, sessionId, withImages],
	);
	const sendFollowUp = useCallback(
		(message: string, images?: ImageWire[]) =>
			client.request(machine, { t: "follow_up", sessionId, message, ...withImages(images) }),
		[client, machine, sessionId, withImages],
	);
	const onPrompt = useMemo(() => local(sendPrompt), [local, sendPrompt]);
	const onSteer = useMemo(() => local(sendSteer), [local, sendSteer]);
	const onFollowUp = useMemo(() => local(sendFollowUp), [local, sendFollowUp]);
	const composerInput = useRef<HTMLTextAreaElement>(null);
	/** Takes a queued message back into the composer, unless the agent got it first. */
	const editQueued = async (
		message: string,
		queue: "steering" | "followUp",
	): Promise<{ ok: boolean; error?: string }> => {
		const ack = await client.request(machine, { t: "queue.remove", sessionId, message, queue });
		if (!ack.ok) return ack;
		const { removed, images = [], imagesDropped } = ack.data as QueueRemoveResult;
		if (!removed) return { ok: false, error: "The message was already sent" };
		// What the draft holds now: typing went on while the request was under way.
		const now = store.getSnapshot();
		const restored = restoreMessage(now.draft, now.attachments, message, images);
		store.setDraft(restored.draft, restored.attachments);
		composerInput.current?.focus();
		return imagesDropped
			? { ok: false, error: "The message's images were too large to return: attach them again" }
			: { ok: true };
	};
	const onAbort = useCallback(() => {
		void client.request(machine, { t: "abort", sessionId });
	}, [client, machine, sessionId]);
	const agentCounts = useMemo(
		() => ({ total: view.subagents.size, running: countRunningAgents(view.subagents) }),
		[view.subagents],
	);
	const headerToolbar = useMemo(() => toolbar(agentCounts, status), [toolbar, agentCounts, status]);
	// omp's effort levels, as its `/effort` command lists them: what a model role's `:thinking` suffix may be.
	const effortLevels = useMemo(
		() => view.commands.find(c => c.name === "effort")?.subcommands?.map(s => s.name) ?? [],
		[view.commands],
	);

	return (
		<div className="session" style={themeVars}>
			<SessionHeader
				client={client}
				machine={machine}
				machineInfo={machineInfo}
				sessionId={sessionId}
				info={info}
				view={view}
				readOnly={readOnly}
				toolbar={headerToolbar}
				onShowList={onShowList}
				switchAction={switchAction}
				onSwitch={onSwitch}
				outputOnly={outputOnly}
				onToggleOutputOnly={toggleOutputOnly}
				onOpenModels={openModels}
				capabilities={caps}
			/>
			{fromReplica && <ReplicaBanner machine={machineInfo.name} replica={replica} now={Date.now()} />}
			{info?.movedTo && <MovedBanner movedTo={info.movedTo} now={Date.now()} />}
			{handoff && <HandoffChip wire={handoff} onOpen={onOpenHandoff} />}
			{info?.hops && info.hops.length > 0 && (
				<div className="hop-strip">
					<HopHistory hops={info.hops} now={Date.now()} limit={10} />
				</div>
			)}
			{offline && !fromReplica && !copyPending && (
				<div className="banner banner--offline" role="status">
					Machine {machineInfo.name} is offline.{" "}
					{loading
						? "This session's transcript is not available until it reconnects."
						: "Showing the last transcript received; it updates when the machine reconnects."}
				</div>
			)}
			{lost && (
				<div className="banner banner--err banner--action" role="alert">
					<span className="banner-text">Session unavailable: {lost}</span>
					{canRetry && (
						<button
							type="button"
							className="btn btn--small"
							disabled={retrying}
							onClick={() => client.retry(machine, sessionId)}
						>
							{retrying ? "Retrying…" : "Retry"}
						</button>
					)}
				</div>
			)}
			{info?.access === "held" && (
				<div className="banner banner--warn" role="status">
					Open in another omp process (for example the terminal UI), so omp-web shows it read-only. The transcript
					follows the file as that process writes; take it over once that process has exited.
				</div>
			)}
			{info?.access === "free" && !offline && !info.movedTo && !info.handoff && (
				<Takeover client={client} machine={machine} sessionId={sessionId} backend={backend} onOpen={onOpen} />
			)}
			{view.closed !== null && <div className="banner banner--err banner--pre">Session ended: {view.closed}</div>}
			{view.closed !== null && !readOnly && (
				<Takeover
					client={client}
					machine={machine}
					sessionId={sessionId}
					backend={backend}
					prompt="The agent process is gone; the conversation is saved. Resume it in a new process to continue."
					action="Resume"
					onOpen={onOpen}
				/>
			)}
			<div className="session-body">
				<div className="session-main">
					<div className="session-transcript" ref={transcriptRef} onScrollCapture={onTranscriptScroll}>
						{offline && loading ? (
							<div className="session-offline-empty">
								{copyPending
									? `Loading the gateway's copy of the transcript of ${machineInfo.name}…`
									: `Transcript unavailable while ${machineInfo.name} is offline.`}
							</div>
						) : (
							<>
								{(loadingEarlier || earlierError !== null) && (
									<button
										type="button"
										className="transcript-earlier"
										disabled={loadingEarlier}
										title={earlierError ?? undefined}
										onClick={loadEarlier}
									>
										{loadingEarlier
											? `loading earlier messages… (${omitted.toLocaleString("en-US")} more)`
											: "earlier messages failed to load: retry"}
									</button>
								)}
								<Transcript
									entries={shownEntries}
									stream={shownStream}
									streamDone={view.streamDone}
									activeTools={outputOnly ? NO_TOOLS : background.activeTools}
									working={view.working}
									phase={loading || lost !== null ? "connecting" : "live"}
								/>
								{tail.unread && (
									<IconButton
										icon={ArrowDown}
										label="Jump to latest"
										className="transcript-jump"
										onClick={tail.jump}
									/>
								)}
							</>
						)}
					</div>
					<NoticeList notices={notices} onDismiss={store.dismissNotices} />
					{status && <TodoPanel todos={status.todos} />}
					<ExtensionWidgets widgets={view.widgets} placement="aboveEditor" />
					{!readOnly && (
						<AttentionBar
							items={attention}
							onUseText={text => store.setDraft(appendDraft(store.getSnapshot().draft, text))}
							onDismiss={id => store.dismissAttention(id)}
						/>
					)}
					{status && (
						<QueueList
							queue={status.queue}
							onRemove={
								readOnly
									? undefined
									: (message, queue) =>
											client.request(machine, { t: "queue.remove", sessionId, message, queue })
							}
							onEdit={readOnly ? undefined : editQueued}
						/>
					)}
					{shellRun && !readOnly && (
						<ShellRun
							run={shellRun}
							onStop={() => void client.request(machine, { t: "session.bash_abort", sessionId })}
							onDismiss={() => setShellRun(null)}
						/>
					)}
					{readOnly ? null : request ? (
						<div className="ui-request-wrap">
							<UiRequestDialog
								key={request.id}
								request={request}
								draft={store.formDraft?.requestId === request.id ? store.formDraft.draft : undefined}
								onDraft={keepFormDraft}
								onRespond={response => respond(request.id, response)}
							/>
							{backend === "antigravity" && status?.permissionMode !== "auto" && (
								<div className="ui-perm-bar" data-testid="ui-perm-quick-actions">
									<span className="faint">Tired of confirming?</span>
									{status?.permissionMode !== "edits" && (
										<button
											type="button"
											className="btn btn--small btn--ghost"
											data-testid="ui-perm-edits"
											onClick={() => {
												const next: PermissionMode = "edits";
												savePermissionModePreference(
													typeof localStorage === "undefined" ? undefined : localStorage,
													next,
												);
												void client.request(machine, {
													t: "session.set_permission_mode",
													sessionId,
													mode: next,
												});
											}}
										>
											Auto-approve edits
										</button>
									)}
									<button
										type="button"
										className="btn btn--small"
										data-testid="ui-perm-auto"
										onClick={() => {
											const next: PermissionMode = "auto";
											savePermissionModePreference(
												typeof localStorage === "undefined" ? undefined : localStorage,
												next,
											);
											void client.request(machine, {
												t: "session.set_permission_mode",
												sessionId,
												mode: next,
											});
										}}
									>
										Auto-approve all in session
									</button>
								</div>
							)}
						</div>
					) : (
						<Composer
							key={`${machine}:${sessionId}`}
							history={promptHistory}
							working={view.working}
							disabled={loading || lost !== null || view.closed !== null}
							draft={draft}
							attachments={attachments}
							onDraftChange={store.setDraft}
							commands={commands}
							loadModels={loadModels}
							hasPanel={hasPanel}
							onOpenPanel={openPanel}
							onPrompt={onPrompt}
							onSteer={onSteer}
							onFollowUp={onFollowUp}
							onAbort={onAbort}
							canSteer={caps.steer}
							canShell={canShell}
							agentLabel={backend === "antigravity" ? "Antigravity" : "omp"}
							inputRef={composerInput}
						/>
					)}
					{status && (
						<StatusLine
							machineInfo={machineInfo}
							location={
								fresh && machineInfo ? (
									<>
										{machineInfo.antigravity?.available && (
											<button
												type="button"
												className={`chip chip--button status-backend-btn${backend === "antigravity" ? " status-backend-btn--agy" : ""}${switching?.kind === "backend" ? " status-backend-btn--switching" : ""}`}
												data-testid="fresh-backend-switch"
												disabled={switching !== null}
												aria-busy={switching?.kind === "backend" || undefined}
												title={
													switching?.kind === "backend"
														? `Starting a ${switching.to === "antigravity" ? "Antigravity" : "omp"} session…`
														: backend === "antigravity"
															? "Switch this empty session to omp (keeps your draft)"
															: "Switch this empty session to Antigravity (keeps your draft)"
												}
												onClick={() =>
													void relocate(here, backend === "antigravity" ? "omp" : "antigravity")
												}
											>
												{switching?.kind === "backend" ? (
													<>
														<LoaderCircle aria-hidden="true" />
														switching to {switching.to === "antigravity" ? "agy" : "omp"}…
													</>
												) : backend === "antigravity" ? (
													"agy"
												) : (
													"omp"
												)}
											</button>
										)}
										<ProjectPicker
											client={client}
											machine={machineInfo}
											target={here}
											sessions={machineSessions}
											onSelection={next => void relocate(withWorktree(machineInfo, next))}
											placement="up"
											switching={switching?.kind === "project" ? switching.name : null}
											disabled={switching !== null}
										/>
										{!findProject(machineInfo, here.project)?.chats && (
											<WorktreePicker
												machine={machineInfo}
												target={here}
												onSelection={next => void relocate(next)}
												placement="up"
												switching={switching?.kind === "worktree" ? switching.name : null}
												disabled={switching !== null}
											/>
										)}
									</>
								) : undefined
							}
							status={status}
							progress={progress}
							roles={caps.roles ? roles : null}
							thinkingLevels={effortLevels}
							onUseRole={readOnly || !caps.roles ? undefined : switchRole}
							pickedRole={pickedRole}
							onOpenModels={readOnly || !caps.roles ? undefined : openModels}
							onOpenContext={readOnly || !caps.context ? undefined : openContext}
							onGoal={
								readOnly || !caps.goal ? undefined : op => modeAction({ t: "session.goal", sessionId, op })
							}
							onLoopOff={
								readOnly || !caps.loop
									? undefined
									: () => modeAction({ t: "session.loop", sessionId, args: "" })
							}
						/>
					)}
					<ExtensionWidgets widgets={view.widgets} placement="belowEditor" />
				</div>
				{dockSlot?.tab === "btw" &&
					createPortal(
						<BtwPanel
							client={client}
							machine={machine}
							sessionId={sessionId}
							topics={view.btw}
							readOnly={readOnly}
						/>,
						dockSlot.element,
					)}
				{dockSlot?.tab === "agents" &&
					createPortal(
						readOnly ? (
							<div className="dock-empty">Sub-agents are listed for sessions omp-web hosts.</div>
						) : (
							<AgentsPanel subagents={view.subagents} selectedId={selectedAgent} onSelect={setSelectedAgent} />
						),
						dockSlot.element,
					)}
			</div>
			{subagent && (
				<Suspense fallback={null}>
					<AgentDrawer
						client={client}
						machine={machine}
						sessionId={sessionId}
						subagent={subagent}
						onClose={closeDrawer}
					/>
				</Suspense>
			)}
			{summary && <SummaryDialog summary={summary} onClose={closeSummary} />}
			{contextAnchor && !readOnly && caps.context && (
				<Suspense fallback={null}>
					<ContextPanel
						client={client}
						machine={machine}
						sessionId={sessionId}
						entries={view.entries}
						anchor={contextAnchor}
						onClose={closeContext}
					/>
				</Suspense>
			)}
			{openWindow && !readOnly && (
				<Suspense fallback={null}>
					{openWindow.kind === "command" ? (
						<CommandPanel
							client={client}
							machine={machine}
							sessionId={sessionId}
							spec={openWindow.spec}
							onRun={modeAction}
							onClose={closeWindow}
						/>
					) : openWindow.kind === "settings" ? (
						<SettingsPanel
							client={client}
							machine={machine}
							sessionId={sessionId}
							initialTab={openWindow.tab}
							onClose={closeWindow}
						/>
					) : (
						<TreePanel
							client={client}
							machine={machine}
							sessionId={sessionId}
							usersOnly={openWindow.usersOnly}
							onNavigated={text => {
								if (text) store.setDraft(appendDraft(store.getSnapshot().draft, text));
							}}
							onClose={closeWindow}
						/>
					)}
				</Suspense>
			)}
			{modelsOpen && !readOnly && caps.roles && (
				<Suspense fallback={null}>
					<ModelHub
						client={client}
						machine={machine}
						sessionId={sessionId}
						model={status?.model}
						thinkingLevel={status?.thinkingLevel}
						onRun={runCommand}
						onClose={closeModels}
					/>
				</Suspense>
			)}
		</div>
	);
}
