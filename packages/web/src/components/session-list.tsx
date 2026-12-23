import type { GatewaySessionInfo, MachineSummary, SessionBackend } from "@omp-web/protocol";
import {
	ArrowDownUp,
	Check,
	CircleDot,
	Ellipsis,
	KeyRound,
	Lock,
	MessageSquare,
	Pencil,
	Play,
	Search,
	SquarePen,
	Trash2,
	X,
} from "lucide-react";
import {
	type FormEvent,
	memo,
	type ReactNode,
	type Ref,
	useImperativeHandle,
	type UIEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useModalFocus } from "../hooks/use-modal-focus";
import { ackedSessionId } from "../lib/ack";
import { useSessionCreation } from "../hooks/use-session-creation";
import type { Tone } from "../lib/accounts";
import {
	basename,
	displayPath,
	newSessionTarget,
	type Selection,
	scopeSessions,
	worktreeLabel,
} from "../lib/environment";
import type { SessionRef } from "../lib/route";
import { environmentLabel, listedSessions } from "../lib/handoff";
import { type DotCounts, DOT_LABEL, sessionDot } from "../lib/session-dot";
import { sessionLabel } from "../lib/session-label";
import { searchSessions } from "../lib/session-search";
import { loadSessionSort, saveSessionSort, SESSION_SORTS, type SessionSort, sortSessions } from "../lib/session-sort";
import { formatAbsolute, formatStamp } from "../lib/time";
import { toasts } from "../lib/toasts";
import { useDaemonSessionSearch } from "../lib/use-session-search";
import type { DaemonClient } from "../store/daemon-client";
import { ChipMenu } from "./chip-menu";
import { EnvironmentSelector } from "./environment-selector";
import { HopHistory } from "./handoff/hop-history";
import { NotificationBell } from "./notification-settings";
import { PullRequestBadges } from "./pull-requests";
import { ThemeToggle } from "./theme-toggle";
import { IconButton } from "./ui/icon-button";

export type NewSessionCommand = (backend?: SessionBackend) => Promise<string | null>;

interface Props {
	commandRef?: Ref<NewSessionCommand>;
	confirmTarget?: boolean;
	client: DaemonClient;
	machines: readonly MachineSummary[];
	sessions: Readonly<Record<string, readonly GatewaySessionInfo[]>>;
	/** The effective environment selection (already repaired against `machines`). */
	selection: Selection;
	selected: SessionRef | null;
	onSelection(next: Selection): void;
	onSelect(ref: SessionRef | null): void;
	/** The Accounts entry: whether its page is open, how worried its dot looks, and how to open or close it. */
	accounts: { open: boolean; attention: Tone; onToggle(): void };
	/** Reopens the dialog of an environment switch (the "switching…" badge). */
	onOpenHandoff(id: string): void;
	/** If unavailable, require an explicit choice of omp instead. */
	backend?: SessionBackend;
	/** The user picked the agent for new sessions in the New session menu. */
	onBackend(next: SessionBackend): void;
}

const NO_SESSIONS: readonly GatewaySessionInfo[] = [];
/** How many rows mount initially (and each scroll step adds): keeps 500+ session lists responsive on first paint. */
const INITIAL_VISIBLE = 80;
const VISIBLE_STEP = 80;
const MORE_TRIGGER_PX = 240;

/**
 * A row's second line: where it ran, its pull requests, and with what. Parts a session lacks leave no dangling
 * separator.
 */
function SessionSub({ session: s, machine }: { session: GatewaySessionInfo; machine: MachineSummary }): ReactNode {
	const project = displayPath(s.cwd, machine) === "~" ? "~" : basename(s.cwd);
	const detail = [s.model && s.access !== "hosted" ? s.model : "", s.files > 1 ? `${s.files} files` : ""].filter(
		Boolean,
	);
	if (!s.pullRequests) return <span className="side-sub">{[project, ...detail].filter(Boolean).join(", ")}</span>;
	return (
		<span className="side-sub side-sub--prs">
			<span className="side-project">{project}</span>
			<PullRequestBadges links={s.pullRequests} limit={1} />
			{detail.length > 0 && <span className="side-detail">{detail.join(", ")}</span>}
		</span>
	);
}

/** A row's tooltip: the full directory and both times (the row itself shows one, shortened). */
function rowTitle(s: GatewaySessionInfo, machine: MachineSummary): string {
	return [
		displayPath(s.cwd, machine),
		s.modifiedAt > 0 ? `Updated ${formatAbsolute(s.modifiedAt)}` : "",
		s.createdAt > 0 ? `Created ${formatAbsolute(s.createdAt)}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

type PendingAction = "closing" | "resuming" | "deleting";

const PENDING_LABEL: Record<PendingAction, string> = {
	closing: "closing…",
	resuming: "resuming…",
	deleting: "deleting…",
};

interface ConfirmDialogProps {
	title: string;
	sessionName: string;
	body: string;
	confirmLabel: string;
	busyLabel: string;
	danger?: boolean;
	busy: boolean;
	error: string | null;
	onConfirm(): void;
	onCancel(): void;
}

function SessionConfirmDialog({
	title,
	sessionName,
	body,
	confirmLabel,
	busyLabel,
	danger,
	busy,
	error,
	onConfirm,
	onCancel,
}: ConfirmDialogProps): ReactNode {
	const dialogRef = useRef<HTMLDivElement>(null);
	const onModalKeyDown = useModalFocus(dialogRef, { initialFocus: ".confirm-cancel" });

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === "Escape" && !busy) onCancel();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [busy, onCancel]);

	return (
		<div
			className="confirm-overlay"
			data-testid="session-confirm-dialog"
			onClick={e => {
				if (e.target === e.currentTarget && !busy) onCancel();
			}}
		>
			<div
				ref={dialogRef}
				className="confirm-dialog"
				role="alertdialog"
				aria-modal="true"
				aria-labelledby="session-confirm-title"
				tabIndex={-1}
				onKeyDown={onModalKeyDown}
			>
				<div className="confirm-head">
					<h2 id="session-confirm-title">{title}</h2>
					<IconButton icon={X} label="Cancel" disabled={busy} onClick={onCancel} />
				</div>
				<div className="confirm-body">
					<div className="confirm-session" title={sessionName}>
						{sessionName}
					</div>
					<p>{body}</p>
					{error && (
						<div className="form-error" role="alert">
							{error}
						</div>
					)}
				</div>
				<div className="confirm-actions">
					<button type="button" className="btn confirm-cancel" disabled={busy} onClick={onCancel}>
						Cancel
					</button>
					<button
						type="button"
						className={`btn ${danger ? "btn--danger" : "btn--primary"} confirm-accept`}
						disabled={busy}
						onClick={onConfirm}
					>
						{busy ? busyLabel : confirmLabel}
					</button>
				</div>
			</div>
		</div>
	);
}

interface SessionRowProps {
	session: GatewaySessionInfo;
	machine: MachineSummary;
	offline: boolean;
	isSelected: boolean;
	isRecent: boolean;
	pendingAction: PendingAction | undefined;
	renamingDraft: string | null;
	now: number;
	/** Which time the row shows: the one the list is sorted by. */
	timeOf: "modifiedAt" | "createdAt";
	onSelect: (ref: SessionRef) => void;
	onOpenHandoff: (id: string) => void;
	onStartRename: (id: string, title: string) => void;
	onRenameDraft: (id: string, draft: string) => void;
	onCancelRename: () => void;
	onSubmitRename: (e: FormEvent, machineId: string) => void;
	onToggleUnread: (machineId: string, session: GatewaySessionInfo) => void;
	onResume: (machineId: string, id: string) => void;
	onClose: (machineId: string, id: string) => void;
	onAskDelete: (machineId: string, session: GatewaySessionInfo) => void;
}

const SessionRow = memo(function SessionRow({
	session: s,
	machine,
	offline,
	isSelected,
	isRecent,
	pendingAction,
	renamingDraft,
	now,
	timeOf,
	onSelect,
	onOpenHandoff,
	onStartRename,
	onRenameDraft,
	onCancelRename,
	onSubmitRename,
	onToggleUnread,
	onResume,
	onClose,
	onAskDelete,
}: SessionRowProps): ReactNode {
	const isRunning = s.access === "hosted" && s.phase !== "closed";
	const isHeld = s.access === "held";
	const blockedReason = offline ? "Machine is offline" : isHeld ? "Open in another omp process" : undefined;
	const time = s[timeOf];

	return (
		<li
			className={`side-item${isSelected ? " side-item--on" : ""}${isRecent ? " side-item--recent" : ""}${offline ? (s.replica ? " side-item--cached side-item--replica" : " side-item--cached") : ""}`}
			data-session={s.id}
			data-machine={machine.id}
			data-replica={offline ? s.replica?.state : undefined}
		>
			{renamingDraft !== null ? (
				<form className="side-rename" onSubmit={e => onSubmitRename(e, machine.id)}>
					<input
						autoFocus
						onFocus={e => e.currentTarget.select()}
						value={renamingDraft}
						onChange={e => onRenameDraft(s.id, e.target.value)}
						onKeyDown={e => e.key === "Escape" && onCancelRename()}
						onBlur={onCancelRename}
						name="title"
						aria-label={`Rename ${sessionLabel(s)}`}
					/>
				</form>
			) : (
				<button
					type="button"
					className="side-pick"
					onClick={() => onSelect({ machine: machine.id, id: s.id })}
					title={rowTitle(s, machine)}
				>
					<span
						className={`dot dot--${sessionDot(s)}`}
						aria-label={DOT_LABEL[sessionDot(s)]}
						title={DOT_LABEL[sessionDot(s)]}
					/>
					<span className="side-name">
						{s.access === "held" && <Lock size={12} aria-label="open in another omp process" />} {sessionLabel(s)}
						{offline && s.replica && (
							<span
								className="side-replica"
								title={`Copy held by the gateway, as of ${formatAbsolute(s.replica.asOf)}${s.replica.state === "partial" ? " (incomplete: newer data was not copied)" : ""}. Opens read-only.`}
							>
								copy
							</span>
						)}
					</span>
					<span className="side-when">
						{s.unread && <span className="side-unread" role="img" aria-label="unread" />}
						{time > 0 && (
							<time className="side-time" dateTime={new Date(time).toISOString()}>
								{formatStamp(time, now)}
							</time>
						)}
					</span>
					<SessionSub session={s} machine={machine} />
					<span
						className={`side-backend side-backend--${s.backend === "antigravity" ? "agy" : "omp"}`}
						title={s.backend === "antigravity" ? "Antigravity ACP session" : "omp session"}
					>
						{s.backend === "antigravity" ? "agy" : "omp"}
					</span>
					{s.hops && s.hops.length > 0 && (
						<>
							<span className="side-env" data-testid="side-env">
								{environmentLabel(s, machine)}
							</span>
							<HopHistory hops={s.hops} now={now} limit={2} />
						</>
					)}
				</button>
			)}
			{s.handoff?.role === "source" && (
				<button
					type="button"
					className="side-switching"
					data-testid="session-switching"
					title="An environment switch is in progress: show it"
					onClick={() => onOpenHandoff(s.handoff!.id)}
				>
					switching…
				</button>
			)}
			{pendingAction && (
				<span className="side-pending" role="status" data-testid={`session-${pendingAction}`}>
					{PENDING_LABEL[pendingAction]}
				</span>
			)}
			{renamingDraft === null && !pendingAction && (
				<span className="side-actions icon-row">
					<ChipMenu
						label={<Ellipsis size={16} aria-hidden="true" />}
						title="Session actions"
						ariaLabel="Session actions"
						buttonClass="icon-btn side-menu-btn"
						haspopup="menu"
					>
						{close => (
							<div
								className="chip-list side-action-menu"
								role="menu"
								aria-label={`Actions for ${sessionLabel(s)}`}
							>
								<button
									type="button"
									role="menuitem"
									className="chip-option side-action-item"
									data-action="rename"
									disabled={offline || isHeld}
									title={blockedReason}
									onClick={() => {
										close();
										onStartRename(s.id, s.title ?? "");
									}}
								>
									<Pencil size={14} aria-hidden="true" />
									<span>Rename</span>
								</button>
								<button
									type="button"
									role="menuitem"
									className="chip-option side-action-item"
									data-action={s.unread ? "mark-read" : "mark-unread"}
									onClick={() => {
										close();
										onToggleUnread(machine.id, s);
									}}
								>
									{s.unread ? (
										<>
											<Check size={14} aria-hidden="true" />
											<span>Mark as read</span>
										</>
									) : (
										<>
											<CircleDot size={14} aria-hidden="true" />
											<span>Mark as unread</span>
										</>
									)}
								</button>
								{isRunning ? (
									<button
										type="button"
										role="menuitem"
										className="chip-option side-action-item"
										data-action="close"
										disabled={offline}
										title={offline ? "Machine is offline" : undefined}
										onClick={() => {
											close();
											onClose(machine.id, s.id);
										}}
									>
										<X size={14} aria-hidden="true" />
										<span>Close</span>
									</button>
								) : (
									<button
										type="button"
										role="menuitem"
										className="chip-option side-action-item"
										data-action="resume"
										disabled={offline || isHeld}
										title={blockedReason}
										onClick={() => {
											close();
											onResume(machine.id, s.id);
										}}
									>
										<Play size={14} aria-hidden="true" />
										<span>Resume</span>
									</button>
								)}
								<div className="side-action-sep" role="separator" />
								<button
									type="button"
									role="menuitem"
									className="chip-option side-action-item side-action-item--danger"
									data-action="delete"
									disabled={offline || isHeld}
									title={blockedReason}
									onClick={() => {
										close();
										onAskDelete(machine.id, s);
									}}
								>
									<Trash2 size={14} aria-hidden="true" />
									<span>Delete</span>
								</button>
							</div>
						)}
					</ChipMenu>
				</span>
			)}
		</li>
	);
});

export function SessionList({
	commandRef,
	confirmTarget,
	client,
	machines,
	sessions,
	selection,
	selected,
	onSelection,
	onSelect,
	accounts,
	onOpenHandoff,
	backend: preferredBackend = "omp",
	onBackend,
}: Props): ReactNode {
	const [query, setQuery] = useState("");
	// The filter field opens from the Sessions header; closing it clears the filter so no hidden query narrows the list.
	const [searching, setSearching] = useState(false);
	const [sort, setSort] = useState(() =>
		loadSessionSort(typeof localStorage === "undefined" ? undefined : localStorage),
	);
	const pickSort = (next: SessionSort): void => {
		setSort(next);
		saveSessionSort(typeof localStorage === "undefined" ? undefined : localStorage, next);
	};
	const closeSearch = (): void => {
		setSearching(false);
		setQuery("");
	};
	/** A resume refused for want of a login: stays in the sidebar beside its "Open Accounts" button. */
	const [notice, setNotice] = useState<{ text: string; needsAuth: true } | null>(null);
	const creation = useSessionCreation(
		client,
		sessions,
		selection,
		selected,
		accounts.open,
		query,
		searching,
		onSelect,
	);
	// Sessions with an action in flight (closing/resuming/deleting): each keeps its row, marked, while the rest stays usable.
	const [pending, setPending] = useState<ReadonlyMap<string, PendingAction>>(() => new Map());
	// Confirmation popups for permanent delete and unowned-session takeover.
	const [deleteTarget, setDeleteTarget] = useState<{
		machineId: string;
		session: GatewaySessionInfo;
		error: string | null;
	} | null>(null);
	const [takeoverTarget, setTakeoverTarget] = useState<{
		machineId: string;
		session: GatewaySessionInfo;
		message: string;
		error: string | null;
	} | null>(null);
	// What is open now, for requests that answer after the user has moved on to another session.
	const current = useRef(selected);
	current.current = selected;
	const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null);
	// On a phone the open session replaces the list; its row keeps the touch row marker on return.
	const [lastOpened, setLastOpened] = useState<string | null>(null);
	useEffect(() => {
		if (selected) setLastOpened(selected.id);
	}, [selected]);

	const machine = machines.find(m => m.id === selection.machine);
	const offline = machine?.online === false;
	const agyAvailable = machine?.antigravity?.available === true;
	const confirmBackend = preferredBackend === "antigravity" && !agyAvailable;
	const activeBackend = confirmBackend ? "omp" : preferredBackend;
	const machineSessions = machine ? (sessions[machine.id] ?? NO_SESSIONS) : NO_SESSIONS;
	const known = useMemo(() => (machine ? listedSessions(machineSessions) : NO_SESSIONS), [machine, machineSessions]);
	// The list follows the focused project; every worktree of it.
	const scoped = useMemo(() => scopeSessions(known, selection.project, ""), [known, selection.project]);
	const choices = useMemo(() => {
		const options =
			machine?.projects.flatMap(project =>
				project.chats || (selection.project && selection.project !== project.root)
					? []
					: project.worktrees
							.filter(w => !selection.worktree || selection.worktree === w.path)
							.map(worktree => ({ project, worktree })),
			) ?? [];
		if (options.length > 1) {
			const recent = new Map<string, number>();
			for (const s of known) {
				if (!s.worktreeRoot) continue;
				const score = selected?.machine === machine?.id && selected?.id === s.id ? Infinity : s.modifiedAt;
				recent.set(s.worktreeRoot, Math.max(score, recent.get(s.worktreeRoot) ?? 0));
			}
			options.sort((a, b) => (recent.get(b.worktree.path) ?? 0) - (recent.get(a.worktree.path) ?? 0));
		}
		// A chat needs no project, so it is offered whatever the list is focused on.
		const chats = machine?.projects.find(p => p.chats);
		if (chats?.worktrees[0]) options.unshift({ project: chats, worktree: chats.worktrees[0] });
		return options;
	}, [machine, selection.project, selection.worktree, known, selected?.machine, selected?.id]);
	const choice = choices[0];
	// The focused project has no usable worktree: a chat is possible, but only as an explicit choice.
	const confirmChat = !!choice?.project.chats && !!selection.project && selection.project !== choice.project.root;
	const target = newSessionTarget(
		machine,
		choice
			? { machine: selection.machine, project: choice.project.root, worktree: choice.worktree.path }
			: { ...selection, worktree: "" },
	);
	const reason = target.ok ? null : target.reason;
	const busy = !!machine && target.ok && creation.busy(machine.id, target.cwd, activeBackend);
	const create = (cwd: string): void => {
		if (!machine || reason) return;
		setNotice(null);
		void creation.create(machine, cwd, activeBackend);
	};
	useImperativeHandle(commandRef, () => async override => {
		const host = machines.find(m => m.id === selected?.machine);
		const source = selected && sessions[selected.machine]?.find(s => s.id === selected.id);
		if (!host || !source) return "Session location unavailable.";
		if (!host.online) return `${host.name} is offline.`;
		const cwd = source.worktreeRoot;
		if (!cwd || !host.projects.some(p => p.root === source.projectRoot && p.worktrees.some(w => w.path === cwd)))
			return "This worktree is unavailable.";
		const backend = override ?? source.backend ?? "omp";
		if (backend === "antigravity" && !host.antigravity?.available)
			return `Antigravity (agy) is not available on ${host.name}.`;
		return creation.create(host, cwd, backend, true);
	});
	const error = notice ?? creation.failure;
	const revision = useMemo(
		() => `${known.length}:${known.reduce((newest, s) => Math.max(newest, s.modifiedAt), 0)}`,
		[known],
	);
	const daemonSearch = useDaemonSessionSearch(client, machine?.id, !offline, query, revision);
	const daemonMatches = daemonSearch.state === "ready" ? daemonSearch.matches : undefined;
	const shown = useMemo(() => {
		// A filter keeps its relevance order.
		return query.trim() ? searchSessions(scoped, query, daemonMatches) : sortSessions(scoped, sort);
	}, [scoped, query, daemonMatches, sort]);
	const activeCounts = useMemo(
		() =>
			Object.fromEntries(
				machines.map(m => {
					const counts: DotCounts = {};
					for (const s of listedSessions(sessions[m.id] ?? NO_SESSIONS)) {
						if (s.access !== "hosted") continue;
						const dot = sessionDot(s);
						counts[dot] = (counts[dot] ?? 0) + 1;
					}
					return [m.id, counts];
				}),
			),
		[machines, sessions],
	);
	// Progressive rendering: reset the window when switching machine/project/filter, and always include the open row.
	const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE);
	useEffect(() => {
		setVisibleLimit(INITIAL_VISIBLE);
	}, [selection.machine, selection.project, query, sort]);
	const selectedIndex = machine && selected?.machine === machine.id ? shown.findIndex(s => s.id === selected.id) : -1;
	const effectiveLimit = Math.max(visibleLimit, selectedIndex >= 0 ? selectedIndex + 20 : 0);
	const visible = useMemo(() => shown.slice(0, effectiveLimit), [shown, effectiveLimit]);
	const hiddenCount = shown.length - visible.length;
	const onListScroll = useCallback(
		(event: UIEvent<HTMLUListElement>): void => {
			if (hiddenCount <= 0) return;
			const el = event.currentTarget;
			if (el.scrollHeight - el.scrollTop - el.clientHeight < MORE_TRIGGER_PX) {
				setVisibleLimit(n => n + VISIBLE_STEP);
			}
		},
		[hiddenCount],
	);
	// Stable within each minute so clicking/switching sessions does not bust `SessionRow`'s memo.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);

	const setRowPending = useCallback((key: string, action: PendingAction | null): void => {
		setPending(prev => {
			const next = new Map(prev);
			if (action === null) next.delete(key);
			else next.set(key, action);
			return next;
		});
	}, []);

	const sessionsRef = useRef(sessions);
	sessionsRef.current = sessions;

	const close = useCallback(
		async (machineId: string, id: string): Promise<void> => {
			const key = `${machineId}:${id}`;
			setNotice(null);
			setRowPending(key, "closing");
			const ack = await client.request(machineId, { t: "session.close", sessionId: id });
			setRowPending(key, null);
			if (!ack.ok) toasts.error(ack.error);
			// Only the session still open is left; one picked while this closed stays.
			else if (current.current?.machine === machineId && current.current.id === id) onSelect(null);
		},
		[client, onSelect, setRowPending],
	);

	const resume = useCallback(
		async (machineId: string, id: string, confirm = false): Promise<void> => {
			const key = `${machineId}:${id}`;
			setNotice(null);
			setRowPending(key, "resuming");
			const ack = await client.request(machineId, { t: "session.resume", sessionId: id, confirm });
			setRowPending(key, null);
			if (ack.ok) {
				setTakeoverTarget(cur => (cur && cur.machineId === machineId && cur.session.id === id ? null : cur));
				const resumed = ackedSessionId(ack.data);
				if (resumed && current.current?.machine === machineId && current.current.id === id) {
					onSelect({ machine: machineId, id: resumed });
				}
				return;
			}
			if (ack.code === "confirm_takeover") {
				const session = sessionsRef.current[machineId]?.find(s => s.id === id);
				if (session) {
					setTakeoverTarget({ machineId, session, message: ack.error, error: null });
					return;
				}
			}
			if (confirm) {
				setTakeoverTarget(cur =>
					cur && cur.machineId === machineId && cur.session.id === id ? { ...cur, error: ack.error } : cur,
				);
			} else if (ack.code === "auth_required") setNotice({ text: ack.error, needsAuth: true });
			else toasts.error(ack.error);
		},
		[client, onSelect, setRowPending],
	);

	const deleteTargetRef = useRef(deleteTarget);
	deleteTargetRef.current = deleteTarget;
	const confirmDelete = useCallback(async (): Promise<void> => {
		const target = deleteTargetRef.current;
		if (!target) return;
		const { machineId, session } = target;
		const key = `${machineId}:${session.id}`;
		setNotice(null);
		setDeleteTarget(cur => (cur ? { ...cur, error: null } : cur));
		setRowPending(key, "deleting");
		const ack = await client.request(machineId, { t: "session.delete", sessionId: session.id });
		setRowPending(key, null);
		if (!ack.ok) {
			setDeleteTarget(cur =>
				cur && cur.machineId === machineId && cur.session.id === session.id ? { ...cur, error: ack.error } : cur,
			);
			return;
		}
		setDeleteTarget(cur => (cur && cur.machineId === machineId && cur.session.id === session.id ? null : cur));
		if (current.current?.machine === machineId && current.current.id === session.id) onSelect(null);
	}, [client, onSelect, setRowPending]);

	const toggleUnread = useCallback(
		async (machineId: string, session: GatewaySessionInfo): Promise<void> => {
			setNotice(null);
			const ack = session.unread
				? await client.markRead(machineId, session)
				: await client.markUnread(machineId, session);
			if (!ack.ok) toasts.error(ack.error);
		},
		[client],
	);

	const renamingRef = useRef(renaming);
	renamingRef.current = renaming;
	const rename = useCallback(
		async (e: FormEvent, machineId: string): Promise<void> => {
			e.preventDefault();
			const draft = renamingRef.current;
			if (!draft || !draft.draft.trim()) return;
			setNotice(null);
			const ack = await client.request(machineId, {
				t: "session.rename",
				sessionId: draft.id,
				title: draft.draft.trim(),
			});
			if (!ack.ok) toasts.error(ack.error);
			else setRenaming(null);
		},
		[client],
	);
	const startRename = useCallback((id: string, title: string): void => setRenaming({ id, draft: title }), []);
	const updateRenameDraft = useCallback((id: string, draft: string): void => setRenaming({ id, draft }), []);
	const cancelRename = useCallback((): void => setRenaming(null), []);
	const askDelete = useCallback(
		(machineId: string, session: GatewaySessionInfo): void => setDeleteTarget({ machineId, session, error: null }),
		[],
	);
	const cancelDelete = useCallback((): void => setDeleteTarget(null), []);
	const cancelTakeover = useCallback((): void => setTakeoverTarget(null), []);
	const handleClose = useCallback(
		(machineId: string, id: string): void => {
			void close(machineId, id);
		},
		[close],
	);
	const handleResume = useCallback(
		(machineId: string, id: string): void => {
			void resume(machineId, id, false);
		},
		[resume],
	);
	const handleToggleUnread = useCallback(
		(machineId: string, session: GatewaySessionInfo): void => {
			void toggleUnread(machineId, session);
		},
		[toggleUnread],
	);
	const handleSubmitRename = useCallback(
		(e: FormEvent, machineId: string): void => {
			void rename(e, machineId);
		},
		[rename],
	);

	return (
		<aside className="side" aria-label="Sessions">
			<div className="side-title">
				<span className="side-brand">omp-web</span>
				<span className="icon-row side-title-actions">
					<ThemeToggle />
					<NotificationBell />
					<IconButton
						icon={KeyRound}
						label="Accounts"
						className={`accounts-entry${accounts.open ? " icon-btn--on" : ""}`}
						data-attention={accounts.attention}
						aria-current={accounts.open ? "page" : undefined}
						onClick={accounts.onToggle}
					>
						{accounts.attention !== "ok" && accounts.attention !== "off" && (
							<span className={`icon-btn-dot acct-dot--${accounts.attention}`} aria-hidden="true" />
						)}
					</IconButton>
				</span>
			</div>
			<EnvironmentSelector
				client={client}
				machines={machines}
				selection={selection}
				sessions={known}
				activeCounts={activeCounts}
				onSelection={onSelection}
			/>
			{machine && offline && (
				<div className="side-note" role="status">
					{machine.name} is offline. The sessions below are the gateway's cached list.
				</div>
			)}
			<div className="section-head side-section">
				<span className="section-head-title">Sessions</span>
				<span className="section-head-count">{scoped.length}</span>
				<span className="section-head-actions">
					<IconButton
						icon={Search}
						label="Search sessions"
						className={`side-search-toggle${searching ? " icon-btn--on" : ""}`}
						aria-expanded={searching}
						onClick={() => (searching ? closeSearch() : setSearching(true))}
					/>
					<ChipMenu
						buttonClass="icon-btn side-sort-button"
						ariaLabel="Sort sessions"
						title={`Sort sessions: ${SESSION_SORTS.find(option => option.id === sort)!.label}`}
						label={<ArrowDownUp size={16} aria-hidden="true" />}
					>
						{close => (
							<div className="chip-list side-action-menu" role="menu" aria-label="Sort sessions by">
								{SESSION_SORTS.map(option => (
									<button
										type="button"
										role="menuitemradio"
										className="chip-option side-action-item side-sort-option"
										key={option.id}
										data-sort={option.id}
										aria-checked={sort === option.id}
										onClick={() => {
											close();
											pickSort(option.id);
										}}
									>
										<Check size={14} aria-hidden="true" />
										<span>{option.label}</span>
									</button>
								))}
							</div>
						)}
					</ChipMenu>
					{machine &&
					!reason &&
					(choices.length > 1 || agyAvailable || confirmTarget || confirmBackend || confirmChat) ? (
						<ChipMenu
							key={`${machine.id}:${selection.project}`}
							buttonClass="icon-btn side-new-button"
							ariaLabel="New session"
							title="New session"
							label={<SquarePen size={16} aria-hidden="true" />}
							onOpen={creation.leave}
						>
							{close => (
								<div className="chip-list" role="menu" aria-label="New session in">
									{confirmBackend && <div className="chip-group">Antigravity unavailable. Start with omp</div>}
									{agyAvailable && (
										<div className="side-new-backend" role="group" aria-label="Agent">
											{(["omp", "antigravity"] as const).map(option => (
												<button
													type="button"
													role="menuitemradio"
													className="chip-option"
													key={option}
													data-backend={option}
													aria-checked={activeBackend === option}
													title={option === "antigravity" ? "Antigravity" : undefined}
													onClick={() => onBackend(option)}
												>
													{option === "antigravity" ? "agy" : "omp"}
												</button>
											))}
										</div>
									)}
									{choices.map(({ project, worktree }) => (
										<button
											type="button"
											role="menuitem"
											className="chip-option"
											key={worktree.path}
											data-worktree={worktree.path}
											title={displayPath(worktree.path, machine)}
											disabled={creation.busy(machine.id, worktree.path, activeBackend)}
											onClick={() => {
												close();
												create(worktree.path);
											}}
										>
											{project.chats ? (
												<span className="side-new-chat">
													<MessageSquare size={14} aria-hidden="true" />
													Chat without a project
												</span>
											) : (
												`${project.name}: ${worktreeLabel(worktree, machine)}`
											)}
										</button>
									))}
								</div>
							)}
						</ChipMenu>
					) : (
						<IconButton
							icon={SquarePen}
							label="New session"
							className="side-new-button"
							disabled={busy || !!reason}
							aria-busy={busy || undefined}
							title={
								reason ??
								(busy
									? `Starting ${activeBackend === "antigravity" ? "Antigravity" : "omp"}…`
									: target.ok
										? `New ${activeBackend === "antigravity" ? "Antigravity " : ""}session in ${displayPath(target.cwd, machine)}`
										: target.reason)
							}
							onClick={() => target.ok && create(target.cwd)}
						/>
					)}
				</span>
			</div>
			{reason && machine?.online && <div className="side-new-hint">{reason}</div>}
			{searching && (
				<label className="side-search">
					<Search size={14} aria-hidden="true" />
					<input
						autoFocus
						className="side-filter"
						value={query}
						onChange={e => setQuery(e.target.value)}
						onKeyDown={e => e.key === "Escape" && closeSearch()}
						placeholder={`Filter ${scoped.length} sessions`}
						name="filter"
						aria-label="Filter sessions"
					/>
				</label>
			)}
			{daemonSearch.state === "unsupported" && (
				<div className="side-note" role="status" data-testid="search-note">
					This daemon does not support history search; restart it to update. Matching session names and folders
					only.
				</div>
			)}
			{daemonSearch.state === "failed" && (
				<div className="side-note" role="status" data-testid="search-note">
					History search failed: {daemonSearch.error}. Matching session names and folders only.
				</div>
			)}
			<ul className="side-list" onScroll={onListScroll}>
				{creation.starting.map(start => (
					<li
						key={start.creationId}
						className="side-item side-item--starting"
						aria-busy="true"
						data-testid="session-starting"
					>
						<span className="side-pick" title={`${start.machine.name}: ${start.cwd}`}>
							<span className="dot dot--starting" aria-label={DOT_LABEL.starting} />
							<span className="side-name">New session ({start.backend === "antigravity" ? "agy" : "omp"})</span>
							<span className="side-sub">
								{start.machine.name}: {displayPath(start.cwd, start.machine)}
							</span>
						</span>
						<span className="side-pending">starting…</span>
					</li>
				))}
				{machine &&
					visible.map(s => {
						const rowKey = `${machine.id}:${s.id}`;
						return (
							<SessionRow
								key={s.id}
								session={s}
								machine={machine}
								offline={offline}
								isSelected={selected?.machine === machine.id && s.id === selected.id}
								isRecent={s.id === (selected?.id ?? lastOpened)}
								pendingAction={pending.get(rowKey)}
								renamingDraft={renaming?.id === s.id ? renaming.draft : null}
								now={now}
								timeOf={sort === "created" ? "createdAt" : "modifiedAt"}
								onSelect={onSelect}
								onOpenHandoff={onOpenHandoff}
								onStartRename={startRename}
								onRenameDraft={updateRenameDraft}
								onCancelRename={cancelRename}
								onSubmitRename={handleSubmitRename}
								onToggleUnread={handleToggleUnread}
								onResume={handleResume}
								onClose={handleClose}
								onAskDelete={askDelete}
							/>
						);
					})}
				{machine && hiddenCount > 0 && (
					<li className="side-more">
						<button
							type="button"
							className="side-more-btn"
							onClick={() => setVisibleLimit(n => n + VISIBLE_STEP)}
						>
							Show more ({hiddenCount} remaining)
						</button>
					</li>
				)}
				{shown.length === 0 && creation.starting.length === 0 && (
					<li className="side-none">{scoped.length === 0 ? "No sessions" : "No match"}</li>
				)}
			</ul>
			{error && (
				<div className="form-error" role="alert">
					<span>{error.text}</span>
					{!notice &&
						creation.failure &&
						!error.needsAuth &&
						machine?.online &&
						creation.failure.machine === machine.id &&
						creation.failure.backend === activeBackend &&
						choices.some(c => c.worktree.path === creation.failure?.cwd) && (
							<button type="button" className="btn btn--small" onClick={() => create(creation.failure!.cwd)}>
								Retry
							</button>
						)}
					{error.needsAuth && !accounts.open && (
						<>
							{" "}
							<button type="button" className="btn btn--small" onClick={accounts.onToggle}>
								Open Accounts
							</button>
						</>
					)}
					<IconButton
						icon={X}
						small
						label="Dismiss"
						onClick={() => {
							setNotice(null);
							creation.dismissFailure();
						}}
					/>
				</div>
			)}
			{deleteTarget && (
				<SessionConfirmDialog
					title="Delete session?"
					sessionName={sessionLabel(deleteTarget.session)}
					body={
						deleteTarget.session.access === "hosted"
							? "This will stop the running session and permanently delete its transcript from disk. This cannot be undone."
							: "This will permanently delete this session and its transcript from disk. This cannot be undone."
					}
					confirmLabel="Delete"
					busyLabel="Deleting…"
					danger
					busy={pending.get(`${deleteTarget.machineId}:${deleteTarget.session.id}`) === "deleting"}
					error={deleteTarget.error}
					onConfirm={() => void confirmDelete()}
					onCancel={cancelDelete}
				/>
			)}
			{takeoverTarget && (
				<SessionConfirmDialog
					title="Resume session?"
					sessionName={sessionLabel(takeoverTarget.session)}
					body={takeoverTarget.message}
					confirmLabel="Resume anyway"
					busyLabel="Resuming…"
					busy={pending.get(`${takeoverTarget.machineId}:${takeoverTarget.session.id}`) === "resuming"}
					error={takeoverTarget.error}
					onConfirm={() => void resume(takeoverTarget.machineId, takeoverTarget.session.id, true)}
					onCancel={cancelTakeover}
				/>
			)}
		</aside>
	);
}
