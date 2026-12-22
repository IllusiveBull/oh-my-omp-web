import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { activeBranchIds, type SessionTreeNode } from "@omp-web/protocol";

const EXCERPT_CHARS = 160;

function excerpt(text: string): string {
	// Only the head matters: do not normalize a whole pasted file.
	const flat = text
		.slice(0, EXCERPT_CHARS * 4)
		.replace(/\s+/g, " ")
		.trim();
	return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS)}…` : flat;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block?.type === "image") parts.push("[image]");
	}
	return parts.join(" ");
}

/** What `entry` is listed as; null for entries that are no place to go back to (tool calls and results, markers). */
function listed(entry: SessionEntry): Pick<SessionTreeNode, "kind" | "text"> | null {
	if (entry.type === "compaction") return { kind: "compaction", text: excerpt(entry.shortSummary ?? entry.summary) };
	if (entry.type === "branch_summary") return { kind: "branch_summary", text: excerpt(entry.summary) };
	if (entry.type !== "message") return null;
	const { role } = entry.message;
	if (role !== "user" && role !== "assistant") return null;
	const text = excerpt(textOf(entry.message.content));
	return text === "" ? null : { kind: role, text };
}

/** The entries worth navigating to, each linked to the nearest one before it on its path (parents come first in `entries`). */
export function sessionTree(entries: readonly SessionEntry[], leafId: string | null): SessionTreeNode[] {
	const active = new Set(activeBranchIds(new Map(entries.map(entry => [entry.id, entry.parentId])), leafId));
	/** Entry id → the listed entry its children hang from. */
	const anchors = new Map<string, string | null>();
	const nodes: SessionTreeNode[] = [];
	for (const entry of entries) {
		const parentId = entry.parentId === null ? null : (anchors.get(entry.parentId) ?? null);
		const shown = listed(entry);
		anchors.set(entry.id, shown ? entry.id : parentId);
		if (shown) {
			nodes.push({ id: entry.id, parentId, ...shown, timestamp: entry.timestamp, active: active.has(entry.id) });
		}
	}
	return nodes;
}
