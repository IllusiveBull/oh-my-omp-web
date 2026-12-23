/**
 * Mermaid diagrams in Markdown. Upstream's `Markdown` renders a ```mermaid fence as `<pre><code class="language-mermaid">`
 * and offers no code-block hook, so, like markdown-images.ts, this works on its markup: a MutationObserver finds those
 * blocks anywhere in the page and replaces the `<pre>`'s content with the drawn SVG. The `<pre>` itself stays in place
 * (StreamingMarkdown tracks its root's child nodes by count), and keeps the source in `data-mermaid` so a theme switch
 * can draw it again. Mermaid is large and most transcripts hold no diagram: it is fetched at the first one.
 *
 * A fence that is still streaming is rebuilt on every token; a block is drawn only after it stayed in the page for
 * {@link SETTLE_MS}, and source that does not parse (an unfinished diagram) is left as code.
 */
import type { Mermaid } from "mermaid";

type Theme = "dark" | "light";

const SELECTOR = ".tr-md pre > code.language-mermaid";
/** Attribute of a drawn `<pre>` holding the diagram's source. */
export const MERMAID_SOURCE = "data-mermaid";
const SETTLE_MS = 250;
const CACHE_MAX = 64;
const ELEMENT_NODE = 1;

let loading: Promise<Mermaid> | null = null;
let configured: Theme | null = null;
let nextId = 0;
/** Mermaid keeps global state while it draws: one diagram at a time. */
let queue: Promise<unknown> = Promise.resolve();
/** SVG per theme + source, or `null` when the source does not parse. */
const drawn = new Map<string, Promise<string | null>>();

function load(): Promise<Mermaid> {
	loading ??= import("mermaid").then(
		m => m.default,
		err => {
			loading = null; // the link dropped: the next diagram asks again
			throw err;
		},
	);
	return loading;
}

function currentTheme(): Theme {
	const set = document.documentElement.dataset.theme;
	if (set === "dark" || set === "light") return set;
	return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

async function svgOf(mermaid: Mermaid, source: string, theme: Theme): Promise<string | null> {
	if (configured !== theme) {
		mermaid.initialize({
			startOnLoad: false,
			securityLevel: "strict",
			theme: theme === "dark" ? "dark" : "default",
			fontFamily: getComputedStyle(document.body).fontFamily,
		});
		configured = theme;
	}
	if ((await mermaid.parse(source, { suppressErrors: true })) === false) return null;
	try {
		return (await mermaid.render(`omp-mermaid-${nextId++}`, source)).svg;
	} catch {
		return null;
	}
}

function draw(source: string, theme: Theme): Promise<string | null> {
	const key = `${theme}\n${source}`;
	let pending = drawn.get(key);
	if (!pending) {
		const run = (): Promise<string | null> => load().then(mermaid => svgOf(mermaid, source, theme));
		pending = queue = queue.then(run, run);
		pending.catch(() => drawn.delete(key)); // load failed: a later sighting tries again
		drawn.set(key, pending);
		if (drawn.size > CACHE_MAX) drawn.delete(drawn.keys().next().value!);
	}
	return pending;
}

function show(pre: HTMLElement, source: string): void {
	const theme = currentTheme();
	void draw(source, theme).then(
		svg => {
			// Gone (a streaming tail was rebuilt), or drawn again since for another theme.
			if (svg === null || !pre.isConnected || currentTheme() !== theme) return;
			const shown = pre.getAttribute(MERMAID_SOURCE);
			if (shown === null ? pre.querySelector(":scope > code")?.textContent !== source : shown !== source) return;
			pre.setAttribute(MERMAID_SOURCE, source);
			pre.classList.add("md-mermaid");
			pre.innerHTML = svg;
		},
		() => {},
	);
}

function take(code: Element): void {
	const pre = code.parentElement;
	if (!pre || pre.hasAttribute(MERMAID_SOURCE)) return;
	setTimeout(() => {
		if (!code.isConnected || code.parentElement !== pre) return;
		const source = code.textContent ?? "";
		if (source.trim() !== "") show(pre, source);
	}, SETTLE_MS);
}

function scan(root: Element): void {
	if (root.matches(SELECTOR)) take(root);
	for (const code of Array.from(root.querySelectorAll(SELECTOR))) take(code);
}

function redrawAll(): void {
	for (const pre of Array.from(document.querySelectorAll<HTMLElement>(`pre[${MERMAID_SOURCE}]`))) {
		show(pre, pre.getAttribute(MERMAID_SOURCE)!);
	}
}

/** Draws every Mermaid block of the page's Markdown, now and as it appears; redraws them on a theme switch. */
export function followMermaid(): void {
	new MutationObserver(records => {
		for (const record of records) {
			for (const added of Array.from(record.addedNodes)) {
				if (added.nodeType === ELEMENT_NODE) scan(added as Element);
			}
		}
	}).observe(document.body, { childList: true, subtree: true });
	scan(document.body);
	new MutationObserver(redrawAll).observe(document.documentElement, { attributeFilter: ["data-theme"] });
	matchMedia("(prefers-color-scheme: dark)").addEventListener("change", redrawAll);
}
