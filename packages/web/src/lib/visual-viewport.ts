/**
 * iOS pans the page under the soft keyboard instead of resizing it: `.app` (fixed, inset 0) and the full-screen sheets
 * stay as tall as the screen, so a sheet's top (the model hub's close button) slides out of reach. Closing the keyboard
 * can leave the page panned as well (an installed PWA above all): fixed elements are drawn back in place while taps
 * still hit the panned page, so a tap on the composer lands on the status line below it.
 *
 * Publishes the visual viewport as `--vv-top` / `--vv-bottom` (insets from the layout viewport) and `--vv-height` on
 * the root, for the full-screen layers to follow, and scrolls a leftover pan away once nothing editable has focus.
 * Only while something editable has focus: no soft keyboard can be up otherwise, and iOS can report a transient,
 * tiny visual viewport (resuming from the background, mid keyboard animation) with no resize after it, which would
 * leave the shell squeezed into a strip at the top of the screen. For the same reason every change is measured again
 * a few times while it settles, so a reading taken mid-transition does not stick while editing either.
 * Pinch zoom leaves the layers alone: following it would reflow the page to the zoomed area.
 */
export function followVisualViewport(): void {
	const viewport = window.visualViewport;
	if (!viewport) return;
	const root = document.documentElement.style;

	const editing = (): boolean => {
		const el = document.activeElement;
		return el instanceof HTMLElement && (el.isContentEditable || el.matches("input, textarea, select"));
	};

	const clear = (): void => {
		root.removeProperty("--vv-top");
		root.removeProperty("--vv-bottom");
		root.removeProperty("--vv-height");
	};

	const measure = (): void => {
		if (Math.abs(viewport.scale - 1) > 0.01) return clear();
		if (!editing()) {
			if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
			return clear();
		}
		const bottom = Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height);
		root.setProperty("--vv-top", `${viewport.offsetTop}px`);
		root.setProperty("--vv-bottom", `${bottom}px`);
		root.setProperty("--vv-height", `${viewport.height}px`);
	};

	let settling: ReturnType<typeof setTimeout>[] = [];
	const update = (): void => {
		measure();
		for (const timer of settling) clearTimeout(timer);
		settling = SETTLE_MS.map(ms => setTimeout(measure, ms));
	};

	update();
	viewport.addEventListener("resize", update);
	viewport.addEventListener("scroll", update);
	window.addEventListener("resize", update);
	window.addEventListener("pageshow", update);
	// Focus decides whether a keyboard can be up; it closes after focus leaves, and iOS does not always report the
	// viewport change that follows. Coming back from the background, iOS may also have measured mid-transition.
	document.addEventListener("focusin", update);
	document.addEventListener("focusout", update);
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible") update();
	});
}

/** Delays after a viewport or focus change at which it is measured again, covering iOS keyboard and resume animations. */
const SETTLE_MS = [100, 350, 1000];
