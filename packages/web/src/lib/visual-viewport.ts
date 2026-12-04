/**
 * iOS pans the page under the soft keyboard instead of resizing it: `.app` (fixed, inset 0) and the full-screen sheets
 * stay as tall as the screen, so a sheet's top (the model hub's close button) slides out of reach. Closing the keyboard
 * can leave the page panned as well (an installed PWA above all): fixed elements are drawn back in place while taps
 * still hit the panned page, so a tap on the composer lands on the status line below it.
 *
 * Publishes the visual viewport as `--vv-top` / `--vv-bottom` (insets from the layout viewport) and `--vv-height` on
 * the root, for the full-screen layers to follow, and scrolls a leftover pan away once nothing editable has focus.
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

	const apply = (): void => {
		if (Math.abs(viewport.scale - 1) > 0.01) {
			root.removeProperty("--vv-top");
			root.removeProperty("--vv-bottom");
			root.removeProperty("--vv-height");
			return;
		}
		if (!editing() && (window.scrollX !== 0 || window.scrollY !== 0)) window.scrollTo(0, 0);
		const bottom = Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height);
		root.setProperty("--vv-top", `${viewport.offsetTop}px`);
		root.setProperty("--vv-bottom", `${bottom}px`);
		root.setProperty("--vv-height", `${viewport.height}px`);
	};

	apply();
	viewport.addEventListener("resize", apply);
	viewport.addEventListener("scroll", apply);
	// The keyboard closes after focus leaves, and iOS does not always report the viewport change that follows.
	document.addEventListener("focusout", () => setTimeout(apply, 300));
}
