/**
 * Opens the summary behind a compaction or branch divider. Upstream's transcript puts it only in the divider's `title`,
 * out of reach on touch screens and cut short by the browser. Like transcript-times.ts, this works on upstream's
 * markup: dividers whose `title` is the summary of an entry become buttons; only attributes are added.
 */
import { Markdown } from "@oh-my-pi/collab-web/src/components/transcript/Markdown";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import { X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { useModalFocus } from "../hooks/use-modal-focus";
import { IconButton } from "./ui/icon-button";

const DIVIDER = "tr-divider";
const ELEMENT_NODE = 1;

export interface TranscriptSummary {
	title: string;
	text: string;
}

/** The summaries by the `title` upstream gives their divider. */
function summariesOf(entries: readonly SessionEntry[]): Map<string, TranscriptSummary> {
	const found = new Map<string, TranscriptSummary>();
	for (const entry of entries) {
		if (entry.type === "compaction") {
			const text = entry.summary || entry.shortSummary;
			if (text) found.set(entry.shortSummary ?? entry.summary, { title: "Compaction summary", text });
		} else if (entry.type === "branch_summary" && entry.summary) {
			found.set(entry.summary, { title: "Branch summary", text: entry.summary });
		}
	}
	return found;
}

function isDivider(node: Node): node is Element {
	return (
		node.nodeType === ELEMENT_NODE && ((node as Element).getAttribute("class") ?? "").split(/\s+/).includes(DIVIDER)
	);
}

/** Makes the dividers in the transcript under `ref` that stand for a summary open it (click, Enter or Space). */
export function useTranscriptSummaries(
	ref: RefObject<HTMLElement | null>,
	entries: readonly SessionEntry[],
	onOpen: (summary: TranscriptSummary) => void,
): void {
	const summaries = useRef(new Map<string, TranscriptSummary>());
	const open = useRef(onOpen);
	open.current = onOpen;
	const syncRef = useRef<(() => void) | null>(null);

	useEffect(() => {
		const container = ref.current;
		if (!container) return;

		const sync = (): void => {
			for (const divider of Array.from(container.querySelectorAll(`.${DIVIDER}`))) {
				if (summaries.current.has(divider.getAttribute("title") ?? "")) {
					divider.setAttribute("role", "button");
					divider.setAttribute("tabindex", "0");
					divider.setAttribute("aria-haspopup", "dialog");
				} else if (divider.hasAttribute("role")) {
					for (const name of ["role", "tabindex", "aria-haspopup"]) divider.removeAttribute(name);
				}
			}
		};
		syncRef.current = sync;

		const activate = (event: Event): void => {
			for (let node = event.target as Node | null; node && node !== container; node = node.parentNode) {
				if (!isDivider(node)) continue;
				const summary = summaries.current.get(node.getAttribute("title") ?? "");
				if (!summary) return;
				event.preventDefault();
				open.current(summary);
				return;
			}
		};
		const onKeyDown = (event: KeyboardEvent): void => {
			if (event.key === "Enter" || event.key === " ") activate(event);
		};
		container.addEventListener("click", activate);
		container.addEventListener("keydown", onKeyDown);

		// Upstream reveals hidden earlier rows without the entries changing.
		const observer =
			typeof MutationObserver === "function"
				? new MutationObserver(records => {
						for (const record of records) {
							for (const node of Array.from(record.addedNodes)) {
								if (node.nodeType !== ELEMENT_NODE) continue;
								if (isDivider(node) || (node as Element).querySelector(`.${DIVIDER}`)) return sync();
							}
						}
					})
				: null;
		observer?.observe(container, { childList: true, subtree: true });

		return () => {
			syncRef.current = null;
			container.removeEventListener("click", activate);
			container.removeEventListener("keydown", onKeyDown);
			observer?.disconnect();
		};
	}, [ref]);

	useEffect(() => {
		summaries.current = summariesOf(entries);
		syncRef.current?.();
	}, [entries]);
}

export function SummaryDialog({ summary, onClose }: { summary: TranscriptSummary; onClose(): void }): ReactNode {
	const sheet = useRef<HTMLDivElement>(null);
	const onModalKeyDown = useModalFocus(sheet);
	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div className="handoff-overlay" data-testid="summary-dialog">
			<div
				ref={sheet}
				className="handoff-sheet cmd-panel"
				role="dialog"
				aria-modal="true"
				aria-label={summary.title}
				tabIndex={-1}
				onKeyDown={onModalKeyDown}
			>
				<div className="handoff-head">
					<h2>{summary.title}</h2>
					<IconButton icon={X} className="handoff-close" label="Close" onClick={onClose} />
				</div>
				<div className="handoff-body">
					<div className="cmd-output cmd-output--md tr-md">
						<Markdown text={summary.text} />
					</div>
				</div>
			</div>
		</div>
	);
}
