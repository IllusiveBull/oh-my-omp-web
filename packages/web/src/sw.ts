// App-shell service worker and Web Push receiver. __SW_VERSION__ / __SW_PRECACHE__ are injected by scripts/build.ts.
// What a push or a click means is decided in lib/push-message.ts (unit-tested); this file only wires it to the browser.
import {
	notificationRoute,
	notificationsOfThread,
	openMessage,
	pickAppWindow,
	planPush,
	type WindowCandidate,
} from "./lib/push-message";

declare const __SW_VERSION__: string;
declare const __SW_PRECACHE__: string[];

interface SwWindowClient extends WindowCandidate {
	focus(): Promise<unknown>;
	postMessage(message: unknown): void;
}
interface SwNotification {
	tag: string;
	data: unknown;
	close(): void;
}
interface SwScope {
	skipWaiting(): Promise<void>;
	clients: {
		claim(): Promise<void>;
		matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<SwWindowClient[]>;
		openWindow(url: string): Promise<unknown>;
	};
	registration: {
		showNotification(title: string, options: object): Promise<void>;
		getNotifications(): Promise<SwNotification[]>;
	};
	addEventListener(type: "install" | "activate", cb: (e: SwExtendable) => void): void;
	addEventListener(type: "fetch", cb: (e: SwFetchEvent) => void): void;
	addEventListener(type: "push", cb: (e: SwPushEvent) => void): void;
	addEventListener(type: "notificationclick", cb: (e: SwNotificationClickEvent) => void): void;
}
interface SwExtendable extends Event {
	waitUntil(p: Promise<unknown>): void;
}
interface SwFetchEvent extends SwExtendable {
	request: Request;
	respondWith(r: Promise<Response> | Response): void;
}
interface SwPushEvent extends SwExtendable {
	data: { text(): string } | null;
}
interface SwNotificationClickEvent extends SwExtendable {
	notification: SwNotification;
}

const sw = self as unknown as SwScope;
const CACHE = `omp-web-shell-${__SW_VERSION__}`;
// Gateway routes that must never be intercepted: the WebSocket upgrade, the HTTP API, and the login page (served
// without a session and never part of the shell).
const BYPASS = ["/ws", "/api/", "/login/"];
/** How long a navigation waits on the network before falling back to the cached shell on a stalled link. */
const NAVIGATE_TIMEOUT_MS = 2_000;

// skipWaiting + clients.claim: a new build takes over immediately; main.tsx reloads the page on controllerchange.
sw.addEventListener("install", e => {
	e.waitUntil(
		caches
			.open(CACHE)
			.then(c => c.addAll(__SW_PRECACHE__))
			.then(() => sw.skipWaiting()),
	);
});

sw.addEventListener("activate", e => {
	e.waitUntil(
		caches
			.keys()
			.then(keys =>
				Promise.all(keys.filter(k => k.startsWith("omp-web-shell-") && k !== CACHE).map(k => caches.delete(k))),
			)
			.then(() => sw.clients.claim()),
	);
});

sw.addEventListener("fetch", e => {
	const { request } = e;
	if (request.method !== "GET") return;
	const url = new URL(request.url);
	if (url.origin !== location.origin) return;
	if (BYPASS.some(p => url.pathname === p.replace(/\/$/, "") || url.pathname.startsWith(p))) return;
	if (request.headers.get("upgrade")) return;

	if (request.mode === "navigate") {
		// Network-first so an expired session gets the login page and deploys take effect quickly, but cap the wait
		// when a cached shell exists so a stalled link does not leave the page blank for tens of seconds.
		const network = fetch(request).then(res => {
			if (res.ok && url.pathname === "/") {
				const copy = res.clone(); // before the page consumes the body
				void caches.open(CACHE).then(c => c.put("/", copy));
			} else if (res.status === 401) {
				// Session expired: drop the cached shell so a reload always lands on the login page.
				void caches.open(CACHE).then(c => c.delete?.("/"));
			}
			return res;
		});
		const cached = typeof caches.match === "function" ? caches.match("/") : Promise.resolve(undefined);
		e.respondWith(
			(async () => {
				const fallback = await cached;
				if (!fallback) return network.catch(() => Response.error());
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					return await Promise.race([
						network.catch(() => fallback),
						new Promise<Response>(resolve => {
							timer = setTimeout(() => resolve(fallback), NAVIGATE_TIMEOUT_MS);
						}),
					]);
				} finally {
					clearTimeout(timer);
				}
			})(),
		);
		if (typeof e.waitUntil === "function") e.waitUntil(network.catch(() => {}));
		return;
	}
	// Hashed assets and icons are precached and immutable per build: cache-first, network for the rest.
	e.respondWith(caches.match(request).then(hit => hit ?? fetch(request)));
});

// A `notify` shows (or replaces, by thread tag) a notification; a `clear` closes the thread's notifications and shows
// nothing. Malformed or unknown messages are dropped.
sw.addEventListener("push", e => {
	const plan = planPush(e.data?.text() ?? null);
	if (plan.action === "show") e.waitUntil(sw.registration.showNotification(plan.title, plan.options));
	else if (plan.action === "clear") {
		e.waitUntil(
			sw.registration.getNotifications().then(open => {
				for (const notification of notificationsOfThread(plan.thread, open)) notification.close();
			}),
		);
	}
});

// Focus an existing app window and have it route to the session (it may be on another route), else open one.
sw.addEventListener("notificationclick", e => {
	e.notification.close();
	const route = notificationRoute(e.notification.data);
	if (route === null) return;
	e.waitUntil(
		sw.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async windows => {
			const app = pickAppWindow(windows, location.origin);
			if (!app) {
				await sw.clients.openWindow(`/${route}`);
				return;
			}
			await app.focus();
			app.postMessage(openMessage(route));
		}),
	);
});
