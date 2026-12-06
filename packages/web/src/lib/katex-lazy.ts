/**
 * Stands in for `katex` in the app bundle: scripts/build.ts resolves every other module's `import … from "katex"` to
 * this file. KaTeX is a third of the code a first page load had to download before anything showed, and most
 * transcripts hold no math, so it is fetched when the first formula is rendered instead.
 *
 * Until it arrived a formula is an `<omp-math>` element holding its TeX source, which typesets itself in place once
 * KaTeX is there (the caller keeps the HTML string it got, so the string cannot be replaced). After that
 * `renderToString` is KaTeX's own, synchronously.
 */
import type { KatexOptions } from "katex";

type Render = (tex: string, options?: KatexOptions) => string;

const TAG = "omp-math";
let render: Render | null = null;
let loading: Promise<void> | null = null;

function load(): Promise<void> {
	loading ??= import("katex").then(
		katex => {
			render = katex.renderToString;
		},
		() => {
			loading = null; // the link dropped: the next formula asks again
		},
	);
	return loading;
}

function define(): void {
	if (typeof customElements === "undefined" || customElements.get(TAG)) return;
	customElements.define(
		TAG,
		class extends HTMLElement {
			connectedCallback(): void {
				if (render) this.typeset();
				else void load().then(() => this.isConnected && this.typeset());
			}

			typeset(): void {
				const options = this.dataset.options;
				if (!render || options === undefined) return;
				delete this.dataset.options; // once
				try {
					this.innerHTML = render(this.textContent ?? "", JSON.parse(options));
				} catch {
					// KaTeX threw outside its own error handling: the source stays.
				}
			}
		},
	);
}

const escape = (text: string): string =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const renderToString: Render = (tex, options) => {
	if (render) return render(tex, options);
	define();
	void load();
	return `<${TAG} data-options="${escape(JSON.stringify(options ?? {}))}">${escape(tex)}</${TAG}>`;
};

/** Resolves once KaTeX is loaded (or failed to load). */
export const katexLoaded = (): Promise<void> => load();
