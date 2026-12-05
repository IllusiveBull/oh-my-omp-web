import { type AppRoute, parseRoute, routeHash } from "./route";

/** The phone layout's breakpoint (shell.css): one pane at a time. */
const PHONE = "(max-width: 720px)";
/** Key under which each history entry records its position, so a pop can tell back from forward. */
const DEPTH = "ompDepth";

/**
 * The pane left of `route` in the phone layout: the dock closes onto the view under it, a session (or Accounts) onto
 * the session list. Null on the list itself.
 */
export function leftOf(route: AppRoute): AppRoute | null {
	if (route.dock !== null) return { main: route.main, dock: null };
	if (route.main !== null) return { main: null, dock: null };
	return null;
}

function depthOf(state: unknown): number | undefined {
	if (typeof state !== "object" || state === null) return undefined;
	const depth = (state as Record<string, unknown>)[DEPTH];
	return typeof depth === "number" ? depth : undefined;
}

function stamp(depth: number): void {
	const state = typeof history.state === "object" && history.state !== null ? history.state : {};
	history.replaceState({ ...state, [DEPTH]: depth }, "");
}

/**
 * On a phone, the back gesture (and button) returns to the pane on the left instead of the previous history entry:
 * from a file deep in the dock back to the session, from a session back to the list, whatever was opened before.
 * Every entry is stamped with its depth so a pop to a lower one is known to be "back"; that entry is then rewritten to
 * the left pane of the view being left. Forward and the wide layout keep plain history.
 */
export function followBackToLeft(): void {
	let depth = depthOf(history.state) ?? 0;
	stamp(depth);
	let shown = location.hash;

	// A fragment navigation adds an unstamped entry; it fires popstate (and hashchange, in browsers that skip popstate).
	const stampNew = (): boolean => {
		if (depthOf(history.state) !== undefined) return false;
		depth += 1;
		stamp(depth);
		return true;
	};

	window.addEventListener("popstate", event => {
		const from = shown;
		if (stampNew()) return;
		const popped = depthOf(event.state) ?? depth;
		const back = popped < depth;
		depth = popped;
		if (!back || !matchMedia(PHONE).matches) return;
		const left = leftOf(parseRoute(from));
		if (left === null) return;
		const hash = routeHash(left);
		if (hash === location.hash) return;
		history.replaceState(history.state, "", hash === "" ? location.pathname + location.search : hash);
		shown = location.hash;
		window.dispatchEvent(new HashChangeEvent("hashchange"));
	});
	window.addEventListener("hashchange", () => {
		stampNew();
		shown = location.hash;
	});
}
