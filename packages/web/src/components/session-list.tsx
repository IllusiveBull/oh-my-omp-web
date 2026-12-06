import type {
	GatewaySessionInfo,
	MachineSummary,
	SessionAttention,
	SessionBackend,
	SessionPhase,
} from "@omp-web/protocol";
import { KeyRound, Lock, Pencil, Search, SquarePen, X } from "lucide-react";
import {
	type FormEvent,
	memo,
	type ReactNode,
	type UIEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { loadPermissionModePreference, startSession } from "../lib/new-session";
import type { Tone } from "../lib/accounts";
import {
	basename,
	displayPath,
	newSessionTarget,
	type Selection,
	scopeSessions,
	startSelection,
} from "../lib/environment";
import type { SessionRef } from "../lib/route";
import { environmentLabel, listedSessions } from "../lib/handoff";
import { sessionLabel } from "../lib/session-label";
import { searchSessions } from "../lib/session-search";
import { formatAbsolute, formatStamp } from "../lib/time";
import { useDaemonSessionSearch } from "../lib/use-session-search";
import type { DaemonClient } from "../store/daemon-client";
import { EnvironmentSelector } from "./environment-selector";
import { HopHistory } from "./handoff/hop-history";
import { NotificationBell } from "./notification-settings";
import { ThemeToggle } from "./theme-toggle";
import { IconButton } from "./ui/icon-button";

interface Props {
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
	/** Preferred backend for New session (only active when the selected machine supports Antigravity). */
	backend?: SessionBackend;
}

const NO_SESSIONS: readonly GatewaySessionInfo[] = [];
/** How many rows mount initially (and each scroll step adds): keeps 500+ session lists responsive on first paint. */
const INITIAL_VISIBLE = 80;
const VISIBLE_STEP = 80;
const MORE_TRIGGER_PX = 240;

/** The session's dot: what it waits on a human for, else its phase (herdr's blocked / working / idle). */
const DOT_LABEL: Record<SessionAttention | SessionPhase, string> = {
	input: "waiting for your answer",
	error: "stopped with an error",
	starting: "starting",
	working: "working",
	idle: "idle",
	closed: "closed",
	stored: "not running",
};

/** A row's second line: where it ran, with what, and when it was created. Parts a session lacks leave no dangling separator. */
function SessionSub({
	session: s,
	machine,
	now,
}: {
	session: GatewaySessionInfo;
	machine: MachineSummary;
	now: number;
}): ReactNode {
	const detail = [
		displayPath(s.cwd, machine) === "~" ? "~" : basename(s.cwd),
		s.model && s.access !== "hosted" ? s.model : "",
		s.files > 1 ? `${s.files} files` : "",
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<span className="side-sub">
			{detail}
			{s.createdAt > 0 && (
				<>
					{detail && " · "}
					<time
						className="side-created"
						dateTime={new Date(s.createdAt).toISOString()}
						title={`Created ${formatAbsolute(s.createdAt)}`}
					>
						{formatStamp(s.createdAt, now)}
					</time>
				</>
			)}
		</span>
	);
}

interface SessionRowProps {
	session: GatewaySessionInfo;
	machine: MachineSummary;
	offline: boolean;
	isSelected: boolean;
	isRecent: boolean;
	isClosing: boolean;
	isConfirming: boolean;
	renamingDraft: string | null;
	now: number;
	onSelect: (ref: SessionRef) => void;
	onOpenHandoff: (id: string) => void;
	onToggleRename: (id: string, title: string) => void;
	onRenameDraft: (id: string, draft: string) => void;
	onCancelRename: () => void;
	onSubmitRename: (e: FormEvent, machineId: string) => void;
	onAskClose: (key: string) => void;
	onCancelClose: () => void;
	onClose: (machineId: string, id: string) => void;
}

const SessionRow = memo(function SessionRow({
	session: s,
	machine,
	offline,
	isSelected,
	isRecent,
	isClosing,
	isConfirming,
	renamingDraft,
	now,
	onSelect,
	onOpenHandoff,
	onToggleRename,
	onRenameDraft,
	onCancelRename,
	onSubmitRename,
	onAskClose,
	onCancelClose,
	onClose,
}: SessionRowProps): ReactNode {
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
			) : isConfirming ? (
				<span className="env-confirm side-confirm" role="group" aria-label={`Confirm closing ${sessionLabel(s)}`}>
					<span className="env-confirm-label" title={sessionLabel(s)}>Close {sessionLabel(s)}?</span>
					<button
						type="button"
						className="btn btn--small btn--danger env-confirm-yes"
						disabled={offline}
						onClick={() => onClose(machine.id, s.id)}
					>
						Close
					</button>
					<button type="button" className="btn btn--small btn--ghost env-confirm-no" onClick={onCancelClose}>
						Cancel
					</button>
				</span>
			) : (
				<button
					type="button"
					className="side-pick"
					onClick={() => onSelect({ machine: machine.id, id: s.id })}
					title={displayPath(s.cwd, machine)}
				>
					<span
						className={`dot dot--${s.attention ?? s.phase}`}
						aria-label={DOT_LABEL[s.attention ?? s.phase]}
						title={DOT_LABEL[s.attention ?? s.phase]}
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
					{s.unread && <span className="side-unread" role="img" aria-label="unread" />}
					<SessionSub session={s} machine={machine} now={now} />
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
			{isClosing && (
				<span className="side-pending" role="status" data-testid="session-closing">
					closing…
				</span>
			)}
			{!isConfirming && (
				<span className="side-actions icon-row">
					<IconButton
						icon={Pencil}
						label="Rename"
						className="side-x side-rename-btn"
						disabled={offline}
						// Keep focus until click so blur cannot cancel and then reopen the editor.
						onMouseDown={e => e.preventDefault()}
						onClick={() => onToggleRename(s.id, s.title ?? "")}
					/>
					{s.access === "hosted" && !isClosing && (
						<IconButton
							icon={X}
							label="Close session"
							danger
							className="side-x"
							disabled={offline}
							onClick={() => onAskClose(`${machine.id}:${s.id}`)}
						/>
					)}
				</span>
			)}
		</li>
	);
});

export function SessionList({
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
}: Props): ReactNode {
	const [query, setQuery] = useState("");
	// The filter field opens from the Sessions header; closing it clears the filter so no hidden query narrows the list.
	const [searching, setSearching] = useState(false);
	const closeSearch = (): void => {
		setSearching(false);
		setQuery("");
	};
	const [notice, setNotice] = useState<{ text: string; needsAuth?: boolean } | null>(null);
	// The folder a session is being started in; its placeholder row leads the list until omp answers.
	const [starting, setStarting] = useState<string | null>(null);
	// Sessions whose close is in flight: each keeps its row, marked, while the rest of the list stays usable.
	const [closing, setClosing] = useState<ReadonlySet<string>>(new Set());
	// The session whose close waits for its confirmation click: one stray tap on a phone must not end a session.
	const [confirming, setConfirming] = useState<string | null>(null);
	// What is open now, for requests that answer after the user has moved on to another session.
	const current = useRef(selected);
	current.current = selected;
	const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null);
	// On a phone the open session replaces the list; its row keeps the touch row actions (Rename, Close) on return.
	const [lastOpened, setLastOpened] = useState<string | null>(null);
	useEffect(() => {
		if (selected) setLastOpened(selected.id);
	}, [selected]);

	const machine = machines.find(m => m.id === selection.machine);
	const offline = machine?.online === false;
	const agyAvailable = machine?.antigravity?.available === true;
	const activeBackend: SessionBackend = agyAvailable ? preferredBackend : "omp";
	const machineSessions = machine ? (sessions[machine.id] ?? NO_SESSIONS) : NO_SESSIONS;
	const known = useMemo(() => (machine ? listedSessions(machineSessions) : NO_SESSIONS), [machine, machineSessions]);
	// The list follows the focused project; every worktree of it.
	const scoped = useMemo(() => scopeSessions(known, selection.project, ""), [known, selection.project]);
	// "New session" starts at once, as omp does; the session's status line moves it to another project or worktree
	// until its first message.
	const start = startSelection(machine, selection, known);
	const target = newSessionTarget(machine, start);

	const create = async (): Promise<void> => {
		if (!machine || !target.ok) return;
		const from = selected;
		setStarting(target.cwd);
		setNotice(null);
		const permMode =
			activeBackend === "antigravity"
				? loadPermissionModePreference(typeof localStorage === "undefined" ? undefined : localStorage)
				: undefined;
		const started = await startSession(client, machine.id, target.cwd, activeBackend, permMode);
		setStarting(null);
		if (!started.ok) setNotice({ text: started.error, needsAuth: started.code === "auth_required" });
		// A session opened while this one started stays open; the new one waits in the list.
		else if (current.current?.machine === from?.machine && current.current?.id === from?.id)
			onSelect({ machine: machine.id, id: started.id });
	};
	const revision = useMemo(
		() => `${known.length}:${known.reduce((newest, s) => Math.max(newest, s.modifiedAt), 0)}`,
		[known],
	);
	const daemonSearch = useDaemonSessionSearch(client, machine?.id, !offline, query, revision);
	const daemonMatches = daemonSearch.state === "ready" ? daemonSearch.matches : undefined;
	const shown = useMemo(() => {
		const matched = searchSessions(scoped, query, daemonMatches);
		// Without a filter, sessions running in an omp process here (hosted) lead; a filter keeps its relevance order.
		return query.trim()
			? matched
			: [...matched.filter(s => s.access === "hosted"), ...matched.filter(s => s.access !== "hosted")];
	}, [scoped, query, daemonMatches]);
	const activeCounts = useMemo(
		() =>
			Object.fromEntries(
				machines.map(m => [
					m.id,
					listedSessions(sessions[m.id] ?? NO_SESSIONS).filter(s => s.access === "hosted").length,
				]),
			),
		[machines, sessions],
	);
	// Progressive rendering: reset the window when switching machine/project/filter, and always include the open row.
	const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE);
	useEffect(() => {
		setVisibleLimit(INITIAL_VISIBLE);
	}, [selection.machine, selection.project, query]);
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

	const close = useCallback(
		async (machineId: string, id: string): Promise<void> => {
			const key = `${machineId}:${id}`;
			setConfirming(null);
			setClosing(ids => new Set(ids).add(key));
			const ack = await client.request(machineId, { t: "session.close", sessionId: id });
			setClosing(ids => {
				const next = new Set(ids);
				next.delete(key);
				return next;
			});
			if (!ack.ok) setNotice({ text: ack.error });
			// Only the session still open is left; one picked while this closed stays.
			else if (current.current?.machine === machineId && current.current.id === id) onSelect(null);
		},
		[client, onSelect],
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
			if (!ack.ok) setNotice({ text: ack.error });
			else setRenaming(null);
		},
		[client],
	);
	const toggleRename = useCallback(
		(id: string, title: string): void => setRenaming(cur => (cur?.id === id ? null : { id, draft: title })),
		[],
	);
	const updateRenameDraft = useCallback((id: string, draft: string): void => setRenaming({ id, draft }), []);
	const cancelRename = useCallback((): void => setRenaming(null), []);
	const askClose = useCallback((key: string): void => setConfirming(key), []);
	const cancelClose = useCallback((): void => setConfirming(null), []);
	const handleClose = useCallback(
		(machineId: string, id: string): void => {
			void close(machineId, id);
		},
		[close],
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
					<IconButton
						icon={SquarePen}
						label="New session"
						className="side-new-button"
						disabled={starting !== null || !target.ok}
						aria-busy={starting !== null || undefined}
						title={
							starting !== null
								? activeBackend === "antigravity"
									? "Starting Antigravity…"
									: "Starting omp…"
								: target.ok
									? `New ${activeBackend === "antigravity" ? "Antigravity " : ""}session in ${displayPath(target.cwd, machine)}`
									: target.reason
						}
						onClick={() => void create()}
					/>
				</span>
			</div>
			{!target.ok && machine?.online && <div className="side-new-hint">{target.reason}</div>}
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
				{machine && starting !== null && (
					<li className="side-item side-item--starting" aria-busy="true" data-testid="session-starting">
						<span className="side-pick">
							<span className="dot dot--starting" aria-label={DOT_LABEL.starting} />
							<span className="side-name">New session</span>
							<span className="side-sub">{displayPath(starting, machine)}</span>
						</span>
						<span className="side-pending">starting…</span>
					</li>
				)}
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
								isClosing={closing.has(rowKey)}
								isConfirming={confirming === rowKey}
								renamingDraft={renaming?.id === s.id ? renaming.draft : null}
								now={now}
								onSelect={onSelect}
								onOpenHandoff={onOpenHandoff}
								onToggleRename={toggleRename}
								onRenameDraft={updateRenameDraft}
								onCancelRename={cancelRename}
								onSubmitRename={handleSubmitRename}
								onAskClose={askClose}
								onCancelClose={cancelClose}
								onClose={handleClose}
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
				{shown.length === 0 && starting === null && (
					<li className="side-none">{scoped.length === 0 ? "No sessions" : "No match"}</li>
				)}
			</ul>
			{notice && (
				<div className="form-error" role="alert">
					<span>{notice.text}</span>
					{notice.needsAuth && !accounts.open && (
						<>
							{" "}
							<button type="button" className="btn btn--small" onClick={accounts.onToggle}>
								Open Accounts
							</button>
						</>
					)}
				</div>
			)}
		</aside>
	);
}
