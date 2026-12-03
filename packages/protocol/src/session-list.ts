import type { GatewaySessionInfo } from "./messages";

/** A `sessions.patch` frame: what changed in one machine's session list since the list the browser already holds. */
export interface SessionsPatch {
	t: "sessions.patch";
	m: string;
	/** Entries that are new or changed, whole. */
	upsert: GatewaySessionInfo[];
	/** Ids no longer listed. */
	remove: string[];
	/** The whole list's ids in list order; absent when the order of the kept entries did not change and nothing was added. */
	order?: string[];
}

/** One machine's session list as a browser holds it: each entry's JSON by id, in list order. */
export type HeldSessionList = ReadonlyMap<string, string>;

/**
 * The frame that brings a browser holding `held` (null: nothing yet) to `latest`: the whole list, a
 * {@link SessionsPatch}, or null when nothing changed. Returns the list the browser holds once the frame is applied.
 * Entries are compared by their JSON; a list with duplicate ids always goes whole.
 */
export function sessionListFrame(
	machine: string,
	held: HeldSessionList | null,
	latest: readonly GatewaySessionInfo[],
): { frame: string | null; held: HeldSessionList } {
	const next = new Map<string, string>();
	for (const info of latest) next.set(info.id, JSON.stringify(info));
	const m = JSON.stringify(machine);
	if (held === null || next.size !== latest.length) {
		const entries = latest.map(info => next.get(info.id)!);
		return { frame: `{"t":"sessions","m":${m},"sessions":[${entries.join(",")}]}`, held: next };
	}
	const upsert: string[] = [];
	for (const [id, json] of next) if (held.get(id) !== json) upsert.push(json);
	const remove: string[] = [];
	const kept: string[] = [];
	for (const id of held.keys()) {
		if (next.has(id)) kept.push(id);
		else remove.push(id);
	}
	const ids = [...next.keys()];
	const reordered = kept.length !== ids.length || kept.some((id, i) => id !== ids[i]);
	if (upsert.length === 0 && remove.length === 0 && !reordered) return { frame: null, held };
	const order = reordered ? `,"order":${JSON.stringify(ids)}` : "";
	return {
		frame: `{"t":"sessions.patch","m":${m},"upsert":[${upsert.join(",")}],"remove":${JSON.stringify(remove)}${order}}`,
		held: next,
	};
}

/** Applies a {@link SessionsPatch} to the list it was computed against. Unchanged entries keep their identity. */
export function applySessionsPatch(
	list: readonly GatewaySessionInfo[],
	patch: Pick<SessionsPatch, "upsert" | "remove" | "order">,
): GatewaySessionInfo[] {
	const byId = new Map(list.map(info => [info.id, info]));
	for (const id of patch.remove) byId.delete(id);
	for (const info of patch.upsert) byId.set(info.id, info);
	return patch.order ? patch.order.flatMap(id => byId.get(id) ?? []) : [...byId.values()];
}
