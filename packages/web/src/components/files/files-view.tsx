import type { FileDiffMode, GitStatus, MachineSummary } from "@omp-web/protocol";
import { RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { displayPath, isDirectoryRoot } from "../../lib/environment";
import {
	type ChangeItem,
	type ChangeStats,
	changeStats,
	describeBranch,
	loadShowIgnored,
	saveShowIgnored,
} from "../../lib/files";
import { FilesApi, type FilesTransport } from "../../lib/files-data";
import { rootsOfMachine } from "../../lib/files-links";
import { FilesStore, type ViewMode } from "../../lib/files-store";
import type { FilesRef } from "../../lib/route";
import { ChangesList } from "./changes-list";
import { DiffStat, useDiffStatFit } from "./diff-stat";
import { FileTree } from "./file-tree";
import { FileViewer } from "./file-viewer";
import { IconButton } from "../ui/icon-button";
import { WorktreePicker } from "../project-picker";

interface Props {
	client: FilesTransport;
	/** The machine's id and its entry in the gateway's list (undefined until the first `machines` frame). */
	machine: string;
	machineInfo: MachineSummary | undefined;
	/** A registered worktree root of that machine, or a session's artifacts root ("" while locating / none yet). */
	root: string;
	/** What the route selects: a file or directory of the root ("" = nothing), the line to show, the diff mode. */
	path: string;
	line?: number;
	diff?: FileDiffMode;
	/** Changes the route; `replace` rewrites the current history entry (tabs) instead of adding one (opening a file). */
	onNavigate(ref: FilesRef, how: "push" | "replace"): void;
	/** Which list is shown beside the viewer: the directory tree, git changes, or session artifacts. */
	tab: FilesTab;
	onTab(tab: FilesTab): void;
	/** Each git status the view loads (null until the first), for the dock toolbar's Changes button. */
	onStatus?(status: GitStatus | null): void;
	/** Why the Files tab cannot be opened (e.g. no worktree selected while viewing session artifacts). */
	filesDisabled?: string;
	/** Override why the Changes tab cannot be opened (e.g. plain directory while viewing session artifacts). */
	changesDisabled?: string;
	/** Why the Artifacts tab cannot be opened (e.g. no session open). */
	artifactsDisabled?: string;
	/** Worktree change stats to show on the Changes tab while browsing Artifacts (where git status is not polled). */
	changesSummary?: ChangeStats;
	/** Shown in the side pane when `root` is empty (e.g. locating or no artifacts in this session yet). */
	emptyState?: { loading?: boolean; message: string };
	/** Called by Refresh when `root` is empty so the caller can re-probe the directory. */
	onRefreshEmpty?(): void;
	/** Lights a dot on the Artifacts tab when the open session produced a new artifact. */
	artifactDot?: boolean;
}

export type FilesTab = "tree" | "changes" | "artifacts";

function browserStorage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null; // reading the property can throw when storage is disabled
	}
}

/**
 * Read-only browsing of one worktree or a session's artifacts directory: the directory tree, git changes, and session
 * artifacts beside a viewer for the selected file (source, Markdown/HTML preview, images, diffs). Narrow screens show
 * the tree or the viewer, one at a time. Loading, polling and caching are the {@link FilesStore}'s; this component
 * wires it to the route and the layout.
 */
export function FilesView({
	client,
	machine,
	machineInfo,
	root,
	path,
	line,
	diff,
	onNavigate,
	tab,
	onTab,
	onStatus,
	filesDisabled,
	changesDisabled,
	artifactsDisabled,
	changesSummary,
	emptyState,
	onRefreshEmpty,
	artifactDot = false,
}: Props): ReactNode {
	const isArtifact = tab === "artifacts";
	const hasRoot = root !== "";
	const directory = isDirectoryRoot(machineInfo, root);
	const git = hasRoot && !isArtifact && machineInfo !== undefined && !directory;
	const store = useMemo(
		() => new FilesStore(new FilesApi(client, machine, root), loadShowIgnored(browserStorage()), git),
		[client, machine, root, git],
	);
	const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
	const online = machineInfo?.online !== false;
	const linkId = machineInfo?.linkId ?? 0;
	const machineName = machineInfo?.name ?? machine;
	const [screen, setScreen] = useState<"list" | "viewer">(path === "" ? "list" : "viewer");

	// Order matters: the machine's state is recorded before loading starts, and the route is applied last.
	useEffect(() => store.setMachine(online, linkId), [store, online, linkId]);
	useEffect(() => {
		if (!hasRoot) return;
		store.start();
		return () => store.stop();
	}, [store, hasRoot]);
	useEffect(() => {
		if (!hasRoot) return;
		store.select({ path, line: line ?? null, diff: diff ?? null });
	}, [store, hasRoot, path, line, diff]);
	useEffect(() => setScreen(path === "" ? "list" : "viewer"), [path]);
	const openedKind = snapshot.file.content?.kind;
	useEffect(() => {
		// A directory has no viewer: the tree is where its entries are.
		if (openedKind === "dir") setScreen("list");
	}, [openedKind]);

	const navigate = (to: string, how: "push" | "replace", options: { line?: number; diff?: FileDiffMode } = {}): void =>
		onNavigate({ machine, root, path: to, ...options }, how);

	const openFile = (to: string): void => {
		setScreen("viewer");
		navigate(to, "push");
	};
	const openChange = (item: ChangeItem): void => {
		if (item.mode === null) {
			// An untracked directory has no diff: show it in the tree.
			onTab("tree");
			navigate(item.path, "push");
			return;
		}
		setScreen("viewer");
		navigate(item.path, "push", { diff: item.mode });
	};
	const changeMode = (mode: ViewMode): void => navigate(path, "replace", mode === "source" ? {} : { diff: mode });

	const status = snapshot.status;
	const branch = !isArtifact && status.data ? describeBranch(status.data.branch) : "";
	const hasData = snapshot.dirs.get("")?.listing != null;
	const changes = isArtifact ? (changesSummary ?? changeStats(null)) : changeStats(status.data);
	const changesTab = useRef<HTMLButtonElement>(null);
	useDiffStatFit(changesTab, changes);
	useEffect(() => {
		if (!isArtifact) onStatus?.(status.data);
	}, [isArtifact, onStatus, status.data]);
	// A directory an omp URL led to (`local://`, `agent://`, …) is not a git worktree: no point saying git failed there.
	const worktree = hasRoot && !isArtifact && rootsOfMachine(machineInfo).includes(root);
	// The project this worktree belongs to: with more than one worktree, the header switches between them.
	const project =
		hasRoot && !isArtifact
			? machineInfo?.projects.find(p => p.root === root || p.worktrees.some(w => w.path === root))
			: undefined;
	const changesWhy =
		changesDisabled ?? (directory && !isArtifact ? "Open a Git repository to see changes." : undefined);
	const rootLabel = hasRoot ? displayPath(root, machineInfo) : "Session artifacts";

	return (
		<div className="files" data-machine={machine} data-root={root} data-screen={screen} data-tab={tab}>
			<header className="files-head">
				<div className="files-title">
					{project && !directory && project.worktrees.length > 1 && (
						<WorktreePicker
							machine={machineInfo}
							target={{ machine, project: project.root, worktree: root }}
							onSelection={next => {
								if (next.worktree !== root) onNavigate({ machine, root: next.worktree, path: "" }, "push");
							}}
						/>
					)}
					<span className="files-root" title={rootLabel}>
						{rootLabel}
					</span>
					{branch && (
						<span className="files-branch" title={`Branch: ${branch}`}>
							{branch}
						</span>
					)}
					<span className="files-machine">{machineName}</span>
				</div>
				<div className="files-head-actions">
					{!isArtifact && (
						<label className="files-toggle">
							<input
								type="checkbox"
								name="show-ignored"
								checked={snapshot.showIgnored}
								onChange={e => {
									store.setShowIgnored(e.target.checked);
									saveShowIgnored(browserStorage(), e.target.checked);
								}}
							/>{" "}
							Show ignored
						</label>
					)}
					<IconButton
						icon={RefreshCw}
						label="Refresh"
						className="files-refresh"
						name="refresh"
						data-busy={status.loading || emptyState?.loading ? "true" : undefined}
						onClick={() => {
							if (hasRoot) store.refresh();
							else onRefreshEmpty?.();
						}}
					/>
				</div>
			</header>
			{snapshot.offline && (
				<div className="files-offline" role="status">
					{machineName} is offline.
					{hasData ? " What is shown was loaded earlier; it reloads when the machine is back." : ""}
				</div>
			)}
			<div className="files-body">
				<nav className="files-side" aria-label={isArtifact ? "Artifacts" : directory ? "Directory" : "Worktree"}>
					<div className="files-tabs" role="tablist">
						<button
							type="button"
							role="tab"
							className={`files-tab${tab === "tree" ? " files-tab--on" : ""}`}
							data-tab="tree"
							disabled={filesDisabled !== undefined && tab !== "tree"}
							title={filesDisabled}
							aria-selected={tab === "tree"}
							onClick={() => onTab("tree")}
						>
							Files
						</button>
						<button
							type="button"
							role="tab"
							ref={changesTab}
							className={`files-tab${tab === "changes" ? " files-tab--on" : ""}`}
							data-tab="changes"
							disabled={changesWhy !== undefined && tab !== "changes"}
							title={changesWhy}
							aria-selected={tab === "changes"}
							onClick={() => onTab("changes")}
						>
							Changes
							{changes.files > 0 && <DiffStat stats={changes} />}
						</button>
						<button
							type="button"
							role="tab"
							className={`files-tab${tab === "artifacts" ? " files-tab--on" : ""}`}
							data-tab="artifacts"
							data-unread={artifactDot ? "true" : undefined}
							disabled={artifactsDisabled !== undefined && tab !== "artifacts"}
							title={artifactsDisabled ?? (artifactDot ? "New artifact in this session" : undefined)}
							aria-selected={tab === "artifacts"}
							onClick={() => onTab("artifacts")}
						>
							Artifacts
							{artifactDot && <span className="files-tab-dot" aria-hidden="true" />}
						</button>
					</div>
					{status.error && status.error.code !== "offline" && worktree && (
						<div className="files-note" data-code={status.error.code}>
							git status unavailable: {status.error.message}
						</div>
					)}
					{status.data?.truncated && tab === "tree" && (
						<div className="files-note" data-kind="truncated">
							git status has more entries than are shown
						</div>
					)}
					<div className="files-side-body">
						{!hasRoot ? (
							<div className="files-note" role="status">
								{emptyState?.message ?? "No artifacts in this session yet."}
							</div>
						) : tab === "changes" ? (
							<ChangesList
								status={status}
								selected={{ path: path === "" ? null : path, mode: diff ?? null }}
								onOpen={openChange}
							/>
						) : (
							<FileTree
								snapshot={snapshot}
								selected={path === "" ? null : path}
								onToggle={p => store.toggleDir(p)}
								onOpen={openFile}
							/>
						)}
					</div>
				</nav>
				<section className="files-main" aria-label="File">
					<FileViewer
						store={store}
						snapshot={snapshot}
						machineName={machineName}
						path={path}
						onMode={changeMode}
						onCrumb={p => navigate(p, "push")}
						onBack={() => setScreen("list")}
					/>
				</section>
			</div>
		</div>
	);
}
