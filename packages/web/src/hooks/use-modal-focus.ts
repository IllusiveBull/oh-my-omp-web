import { type KeyboardEvent, type RefObject, useEffect } from "react";

interface Options {
	/** Whether the modal is currently open. Defaults to true (for modals that mount only while open). */
	open?: boolean;
	/** Selector inside the modal for the initial focus target; defaults to the modal container itself. */
	initialFocus?: string;
}

const FOCUSABLE_TAGS = new Set(["BUTTON", "INPUT", "TEXTAREA", "SELECT"]);

function focusableControls(root: HTMLElement): HTMLElement[] {
	const out: HTMLElement[] = [];
	const walk = (parent: Node): void => {
		for (let i = 0; i < parent.childNodes.length; i++) {
			const child = parent.childNodes[i];
			if (!child || child.nodeType !== 1) continue;
			const el = child as HTMLElement;
			if (el.hasAttribute("hidden")) continue;
			const disabled = "disabled" in el && Boolean((el as HTMLButtonElement).disabled);
			const tabIndex = el.getAttribute("tabindex");
			const focusable =
				!disabled &&
				(tabIndex !== null
					? tabIndex !== "-1"
					: (el.tagName === "A" && el.hasAttribute("href")) || FOCUSABLE_TAGS.has(el.tagName));
			if (focusable) out.push(el);
			walk(el);
		}
	};
	walk(root);
	return out;
}

/**
 * Traps Tab/Shift+Tab focus inside a modal dialog while open, moves focus in on open, and restores focus to the
 * previously focused element on close/unmount (unless focus already moved outside the dialog).
 */
export function useModalFocus(
	ref: RefObject<HTMLElement | null>,
	{ open = true, initialFocus }: Options = {},
): (e: KeyboardEvent<HTMLElement>) => void {
	useEffect(() => {
		if (!open) return;
		const previous = document.activeElement;
		const node = ref.current;
		const target = (initialFocus ? node?.querySelector<HTMLElement>(initialFocus) : null) ?? node;
		target?.focus({ preventScroll: true });
		return () => {
			// Give focus back only if it was still in this dialog (now removed) or fell back to body.
			const active = document.activeElement;
			if (active && active !== document.body && !node?.contains(active)) return;
			if (previous && "isConnected" in previous && previous.isConnected && "focus" in previous) {
				(previous as HTMLElement).focus({ preventScroll: true });
			}
		};
	}, [open, ref, initialFocus]);

	return (e: KeyboardEvent<HTMLElement>): void => {
		if (e.key !== "Tab") return;
		const node = ref.current;
		if (!node) return;
		const controls = focusableControls(node);
		if (controls.length === 0) {
			e.preventDefault();
			node.focus({ preventScroll: true });
			return;
		}
		const first = controls[0]!;
		const last = controls.at(-1)!;
		if (e.shiftKey && (document.activeElement === first || document.activeElement === node)) {
			e.preventDefault();
			last.focus({ preventScroll: true });
		} else if (!e.shiftKey && document.activeElement === last) {
			e.preventDefault();
			first.focus({ preventScroll: true });
		}
	};
}
