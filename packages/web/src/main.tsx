import { createRoot } from "react-dom/client";
import { App } from "./app";
import "./components/ask-record";
import { followCodeBlocks } from "./components/code-copy";
import { initializeTheme } from "./components/theme-toggle";
import { routeOfOpenMessage } from "./lib/push-message";
import { notificationSounds } from "./lib/notification-sound";
import { followBackToLeft } from "./lib/phone-back";
import { followVisualViewport } from "./lib/visual-viewport";
import { followMermaid } from "./lib/mermaid";
import { indexedDbStore, LocalCache } from "./lib/local-cache";
import { DaemonClient, SESSION_CACHE_PREFIX } from "./store/daemon-client";
import "@oh-my-pi/collab-web/src/styles/tokens.css";
import "@oh-my-pi/collab-web/src/styles/base.css";
import "./styles/theme.css";
import "./styles/ui.css";
import "./styles/app.css";
import "./styles/shell.css";
import "./styles/gateway.css";
import "./styles/accounts.css";
import "./styles/files.css";
import "./styles/handoff.css";
import "./styles/terminal.css";

const FIRST_INSTALL_DELAY_MS = 4_000;

initializeTheme();
followVisualViewport();
followBackToLeft();
followMermaid();
followCodeBlocks();

const root = document.getElementById("root");
if (!root) throw new Error("missing #root element");
notificationSounds.initialize();
// Tied to this build (the entry chunk's content-hashed URL): what another build kept is dropped, never reinterpreted.
const cache = new LocalCache(indexedDbStore("omp-web"), import.meta.url, {
	recent: { prefix: SESSION_CACHE_PREFIX, max: 24 },
});
const flushCache = (): void => void cache.flush();
window.addEventListener("pagehide", flushCache);
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flushCache());

/** The service worker answers a navigation from its cached shell; without one the gateway answers (the login page). */
async function dropCachedShell(): Promise<void> {
	if (!("caches" in window)) return;
	for (const name of await caches.keys()) {
		if (name.startsWith("omp-web-shell-")) await (await caches.open(name)).delete("/");
	}
}

/** The login is gone: so is what this device kept under it. Storage that does not answer must not block the reload. */
function forgetAndReload(): void {
	const { promise: timeout, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, 2_000);
	void Promise.race([Promise.allSettled([cache.clear(), dropCachedShell()]), timeout]).then(() => location.reload());
}

const client = new DaemonClient(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`, {
	onSound: notificationSounds.play,
	cache,
	reload: forgetAndReload,
});
client.connect();
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && client.wake());
window.addEventListener("online", () => client.wake());
// Debug handle exposing session stores for inspection; only enabled with `?debug`.
if (new URLSearchParams(location.search).has("debug")) {
	Object.assign(window, { __ompClient: client });
	void import("./components/terminal/debug").then(m => m.exposeTerminals(client));
}
createRoot(root).render(<App client={client} />);

if ("serviceWorker" in navigator) {
	// A new SW claims clients immediately; reload once so the page never keeps running stale JS.
	let hadController = navigator.serviceWorker.controller !== null;
	navigator.serviceWorker.addEventListener("controllerchange", () => {
		if (!hadController) {
			hadController = true; // first install claiming this page: nothing stale to replace
			return;
		}
		location.reload();
	});
	// A clicked push notification asks the page it focused to show its session.
	navigator.serviceWorker.addEventListener("message", event => {
		const route = routeOfOpenMessage(event.data);
		if (route !== null) location.hash = route;
	});
	// A first visit's install downloads every chunk of the app: it starts once the gateway answered and the lists have
	// had time to arrive, so it does not share a slow link with them. A page a worker already controls registers at once.
	const { promise: registration, resolve, reject } = Promise.withResolvers<ServiceWorkerRegistration>();
	const register = (): void => void navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(resolve, reject);
	let registered = hadController;
	if (registered) register();
	registration.catch(err => console.warn("service worker registration failed", err));
	// The browser looks for a new sw.js only when a page loads, so a page left open (an installed PWA above all) kept
	// the old build across deploys. A deploy restarts the gateway: every reconnect's new `hello` asks now. A changed
	// sw.js installs, claims this page, and the controllerchange handler above reloads it; an unchanged one costs a fetch.
	let hello = client.getSnapshot().hello;
	client.subscribe(() => {
		const next = client.getSnapshot().hello;
		if (next === hello) return;
		const reconnected = hello !== null;
		hello = next;
		if (!registered && next !== null) {
			registered = true;
			setTimeout(register, FIRST_INSTALL_DELAY_MS);
		} else if (reconnected && next !== null) void registration.then(r => r.update()).catch(() => {});
	});
}
