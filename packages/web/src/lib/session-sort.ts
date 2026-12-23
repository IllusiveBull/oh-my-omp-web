import type { GatewaySessionInfo } from "@omp-web/protocol";
import { basename } from "./environment";
import { sessionLabel } from "./session-label";

export type SessionSort = "updated" | "created" | "name" | "project";

export const SESSION_SORTS: readonly { id: SessionSort; label: string }[] = [
	{ id: "updated", label: "Last updated" },
	{ id: "created", label: "Created" },
	{ id: "name", label: "Name" },
	{ id: "project", label: "Project" },
];

const SORT_KEY = "omp-web.session-sort";

export function loadSessionSort(storage: Pick<Storage, "getItem"> | undefined): SessionSort {
	try {
		const stored = storage?.getItem(SORT_KEY);
		return SESSION_SORTS.find(sort => sort.id === stored)?.id ?? "updated";
	} catch {
		return "updated";
	}
}

export function saveSessionSort(storage: Pick<Storage, "setItem"> | undefined, sort: SessionSort): void {
	try {
		storage?.setItem(SORT_KEY, sort);
	} catch {
		// Ignore storage failures (private browsing / disabled storage).
	}
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Sorts by `sort`, times newest first; sessions running in an omp process here (hosted) always lead. */
export function sortSessions(sessions: readonly GatewaySessionInfo[], sort: SessionSort): GatewaySessionInfo[] {
	const newest = (a: GatewaySessionInfo, b: GatewaySessionInfo): number => b.modifiedAt - a.modifiedAt;
	const byText = (key: (s: GatewaySessionInfo) => string) => {
		const keys = new Map(sessions.map(s => [s, key(s)]));
		return (a: GatewaySessionInfo, b: GatewaySessionInfo): number =>
			collator.compare(keys.get(a)!, keys.get(b)!) || newest(a, b);
	};
	const compare = {
		updated: () => newest,
		created: () => (a: GatewaySessionInfo, b: GatewaySessionInfo) => b.createdAt - a.createdAt,
		name: () => byText(s => sessionLabel(s)),
		// The path keeps projects of the same name apart.
		project: () =>
			byText(s => {
				const root = s.projectRoot ?? s.cwd;
				return `${basename(root)}\0${root}`;
			}),
	}[sort]();
	return sessions.toSorted((a, b) => Number(b.access === "hosted") - Number(a.access === "hosted") || compare(a, b));
}
