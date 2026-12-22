import type { SessionTreeNode } from "@omp-web/protocol";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useModalFocus } from "../hooks/use-modal-focus";
import { type TreeRow, treeRows } from "../lib/session-tree";
import type { DaemonClient } from "../store/daemon-client";
import { IconButton } from "./ui/icon-button";

/** Summarizing the branch left behind asks the model first. */
const NAVIGATE_TIMEOUT_MS = 320_000;

const KIND: Record<SessionTreeNode["kind"], string> = {
	user: "you",
	assistant: "agent",
	compaction: "compaction",
	branch_summary: "summary",
};

interface Props {
	client: DaemonClient;
	machine: string;
	sessionId: string;
	/** Opened to rewind to a message (`/branch`): only the user's messages. */
	usersOnly: boolean;
	/** The session moved; `text`: the message it went back before, to edit and resend. */
	onNavigated(text: string | undefined): void;
	onClose(): void;
}

/** omp's `/tree` and `/branch`: every branch of the session, and going back to any point of it. */
export function TreePanel({ client, machine, sessionId, usersOnly, onNavigated, onClose }: Props): ReactNode {
	const [nodes, setNodes] = useState<SessionTreeNode[] | null>(null);
	const [onlyUsers, setOnlyUsers] = useState(usersOnly);
	const [filter, setFilter] = useState("");
	const [picked, setPicked] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const sheet = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLUListElement>(null);
	const onModalKeyDown = useModalFocus(sheet);

	useEffect(() => {
		let current = true;
		void client.request(machine, { t: "session.tree", sessionId }).then(ack => {
			if (!current) return;
			if (ack.ok) setNodes((ack.data as { nodes: SessionTreeNode[] }).nodes);
			else setError(ack.error);
		});
		return () => {
			current = false;
		};
	}, [client, machine, sessionId]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (e.key !== "Escape") return;
			if (picked !== null) setPicked(null);
			else onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [picked, onClose]);

	// Where the session is now is at the end of the list.
	useEffect(() => {
		if (nodes && list.current) list.current.scrollTop = list.current.scrollHeight;
	}, [nodes, onlyUsers]);

	const rows = useMemo(() => (nodes ? treeRows(nodes, onlyUsers, filter) : []), [nodes, onlyUsers, filter]);

	const go = async (id: string, summarize: boolean): Promise<void> => {
		setBusy(true);
		setError(null);
		try {
			const ack = await client.request(
				machine,
				{ t: "session.navigate", sessionId, entryId: id, ...(summarize ? { summarize } : {}) },
				NAVIGATE_TIMEOUT_MS,
			);
			if (!ack.ok) return setError(ack.error);
			onNavigated((ack.data as { text?: string }).text);
			onClose();
		} finally {
			setBusy(false);
		}
	};

	const renderRow = ({ node, depth }: TreeRow): ReactNode => (
		<li key={node.id} data-node={node.id} style={{ paddingLeft: `${Math.min(depth, 8) * 14}px` }}>
			<button
				type="button"
				className={`tree-node${node.active ? " tree-node--active" : ""}`}
				aria-expanded={picked === node.id}
				disabled={busy}
				onClick={() => setPicked(picked === node.id ? null : node.id)}
			>
				<span className="tree-node-kind">{KIND[node.kind]}</span>
				<span className="tree-node-text">{node.text}</span>
			</button>
			{picked === node.id && (
				<div className="cmd-actions tree-node-actions">
					<button
						type="button"
						className="btn btn--small btn--primary"
						disabled={busy}
						onClick={() => void go(node.id, false)}
					>
						{node.kind === "user" ? "Rewind and edit this message" : "Continue from here"}
					</button>
					<button
						type="button"
						className="btn btn--small"
						disabled={busy}
						title="The model summarizes the branch you leave, and the summary joins the new one"
						onClick={() => void go(node.id, true)}
					>
						{busy ? "Working…" : "Same, with a summary of what is left behind"}
					</button>
				</div>
			)}
		</li>
	);

	return (
		<div className="handoff-overlay" data-testid="tree-panel">
			<div
				ref={sheet}
				className="handoff-sheet cmd-panel"
				role="dialog"
				aria-modal="true"
				aria-label="Session tree"
				tabIndex={-1}
				onKeyDown={onModalKeyDown}
			>
				<div className="handoff-head">
					<h2>Session tree</h2>
					<IconButton icon={X} className="handoff-close" label="Close" onClick={onClose} />
				</div>
				<div className="handoff-title">
					What came after the point you pick stays as a branch. Files are not changed back.
				</div>
				<div className="handoff-body">
					{error && (
						<div className="form-error" role="alert">
							{error}
						</div>
					)}
					<div className="tree-tools">
						<input
							className="chip-filter"
							name="tree-filter"
							value={filter}
							onChange={e => setFilter(e.target.value)}
							placeholder="Filter"
							aria-label="Filter the tree"
						/>
						<label className="cmd-field--check">
							<input
								type="checkbox"
								name="tree-users"
								checked={onlyUsers}
								onChange={e => setOnlyUsers(e.target.checked)}
							/>
							Only my messages
						</label>
					</div>
					{!nodes && !error && <div className="faint">Loading…</div>}
					{nodes && rows.length === 0 && (
						<div className="faint">{nodes.length === 0 ? "No messages yet." : "No match"}</div>
					)}
					<ul ref={list} className="tree-nodes" aria-label="Session tree">
						{rows.map(renderRow)}
					</ul>
				</div>
			</div>
		</div>
	);
}
