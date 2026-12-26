/**
 * The transcript reduced to the conversation: what the user wrote and the text the model answered. Thinking, tool calls
 * and results, `!` commands, notices (custom messages) and model/thinking markers are left out. Kept besides text: how
 * a reply failed or was aborted, and the compaction and branch dividers, which mark where the context changed.
 */
import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";

const OUTPUT_ONLY_KEY = "omp-web.output-only";

export function loadOutputOnly(): boolean {
	try {
		return localStorage.getItem(OUTPUT_ONLY_KEY) === "1";
	} catch {
		return false;
	}
}

export function saveOutputOnly(on: boolean): void {
	try {
		if (on) localStorage.setItem(OUTPUT_ONLY_KEY, "1");
		else localStorage.removeItem(OUTPUT_ONLY_KEY);
	} catch {
		// Ignore storage failures (private browsing / disabled storage).
	}
}

/** Reduced entries by original: an unchanged entry keeps its identity (upstream's rows are memoised on it). */
const cache = new WeakMap<SessionEntry, SessionEntry | null>();

export function outputEntries(entries: readonly SessionEntry[]): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (const entry of entries) {
		const shown = outputEntry(entry);
		if (shown !== null) out.push(shown);
	}
	return out;
}

/** How many entries there are up to the last one with output: grows only when new output arrives. */
export function outputExtent(entries: readonly SessionEntry[]): number {
	return entries.findLastIndex(entry => outputEntry(entry) !== null) + 1;
}

/** The message with its text alone; null when that leaves nothing to show. */
export function outputMessage(message: AssistantMessage): AssistantMessage | null {
	const content = message.content.filter(block => block.type === "text" && block.text.trim() !== "");
	if (content.length === 0 && message.stopReason !== "error" && message.stopReason !== "aborted") return null;
	return content.length === message.content.length ? message : { ...message, content };
}

function outputEntry(entry: SessionEntry): SessionEntry | null {
	switch (entry.type) {
		case "compaction":
		case "branch_summary":
			return entry;
		case "custom_message":
			// A guest's prompt is a user message; the rest are notices.
			return entry.customType === "collab-prompt" ? entry : null;
		case "message": {
			if (entry.message.role === "user") return entry;
			if (entry.message.role !== "assistant") return null;
			const cached = cache.get(entry);
			if (cached !== undefined) return cached;
			const message = outputMessage(entry.message);
			const shown = message === null ? null : message === entry.message ? entry : { ...entry, message };
			cache.set(entry, shown);
			return shown;
		}
		default:
			return null;
	}
}
