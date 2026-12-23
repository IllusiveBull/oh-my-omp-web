import type { NoticeWire } from "@omp-web/protocol";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { IconButton } from "./ui/icon-button";

/** Longer notices fold to {@link FOLD_LINES} lines (`.notice-text--folded`); shorter ones are always shown whole. */
const FOLD_CHARS = 240;
const FOLD_LINES = 2;

function isLong(message: string): boolean {
	return message.length > FOLD_CHARS || message.trimEnd().split("\n", FOLD_LINES + 1).length > FOLD_LINES;
}

function NoticeRow({
	notice,
	newest,
	onDismiss,
}: {
	notice: NoticeWire;
	newest: boolean;
	onDismiss(): void;
}): ReactNode {
	/** The reader's choice; until there is one, only the newest notice is unfolded. */
	const [chosen, setChosen] = useState<boolean | null>(null);
	const long = isLong(notice.message);
	const open = !long || (chosen ?? newest);
	return (
		<li className={`notice notice--${notice.level}`}>
			<div className={`notice-text${open ? "" : " notice-text--folded"}`}>{notice.message}</div>
			{long && (
				<IconButton
					icon={open ? ChevronUp : ChevronDown}
					small
					className="notice-btn"
					label={open ? "Show less" : "Show more"}
					aria-expanded={open}
					onClick={() => setChosen(!open)}
				/>
			)}
			<IconButton icon={X} small className="notice-btn" label="Dismiss" onClick={onDismiss} />
		</li>
	);
}

/** What omp and slash commands said since the last run started, newest first; dismissing is local to this client. */
export function NoticeList({
	notices,
	onDismiss,
}: {
	notices: readonly NoticeWire[];
	onDismiss(notices: readonly NoticeWire[]): void;
}): ReactNode {
	if (notices.length === 0) return null;
	return (
		<div className="notices">
			{notices.length > 1 && (
				<div className="notices-head">
					<span className="faint">{notices.length} notices</span>
					<button type="button" className="btn btn--small btn--ghost" onClick={() => onDismiss(notices)}>
						Dismiss all
					</button>
				</div>
			)}
			<ul className="notices-list">
				{notices.toReversed().map((notice, i) => (
					<NoticeRow
						key={`${notice.at}:${notice.message}`}
						notice={notice}
						newest={i === 0}
						onDismiss={() => onDismiss([notice])}
					/>
				))}
			</ul>
		</div>
	);
}
