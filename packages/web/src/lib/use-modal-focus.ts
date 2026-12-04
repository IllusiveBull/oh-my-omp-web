import { type RefObject, useEffect, useRef } from "react";

const FOCUSABLE_TAGS = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);

function isFocusable(el: Element): el is HTMLElement {
	if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return false;
	if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return false;
	const tabindex = el.getAttribute("tabindex");
	if (tabindex !== null) {
		const n = Number(tabindex);
		return Number.isFinite(n) && n >= 0;
	}
	const tag = el.tagName.toUpperCase();
	if (tag === "A" || tag === "AREA") return el.hasAttribute("href");
	if (tag === "INPUT" && el.getAttribute("type") === "hidden") return false;
	if (FOCUSABLE_TAGS.has(tag)) return true;
	const editable = el.getAttribute("contenteditable");
	return editable !== null && editable !== "false";
}

function getFocusableElements(root: HTMLElement): HTMLElement[] {
	const result: HTMLElement[] = [];
	const visit = (node: Node): void => {
		for (let i = 0; i < node.childNodes.length; i++) {
			const child = node.childNodes[i];
			if (!child || child.nodeType !== 1) continue;
			const el = child as Element;
			if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") continue;
			if (isFocusable(el)) result.push(el);
			visit(el);
		}
	};
	visit(root);
	return result;
}

export interface UseModalFocusOptions {
	/** Whether the modal is open. Defaults to true (for conditionally-mounted modals). */
	open?: boolean;
	/** Optional Escape key handler. */
	onEscape?: () => void;
	/** Optional predicate controlling whether focus is restored on close/unmount. */
	shouldRestoreFocus?: (dialog: HTMLElement | null) => boolean;
	/** Listen in the capture phase on window (e.g. to intercept before underlying drawers). */
	capture?: boolean;
}

/**
 * Traps Tab/Shift+Tab inside `dialogRef`, focuses the first focusable control (or the dialog itself) on open,
 * restores focus to the previously focused element on close, and optionally handles Escape.
 */
export function useModalFocus(
	dialogRef: RefObject<HTMLElement | null>,
	{ open = true, onEscape, shouldRestoreFocus, capture = false }: UseModalFocusOptions = {},
): void {
	const onEscapeRef = useRef(onEscape);
	onEscapeRef.current = onEscape;
	const shouldRestoreRef = useRef(shouldRestoreFocus);
	shouldRestoreRef.current = shouldRestoreFocus;

	useEffect(() => {
		if (!open) return;
		const dialog = dialogRef.current;
		const previous = document.activeElement;
		if (dialog && !dialog.contains(previous)) {
			const first = getFocusableElements(dialog)[0];
			(first ?? dialog).focus({ preventScroll: true });
		}

		const onKeyDown = (e: KeyboardEvent): void => {
			const currentDialog = dialogRef.current;
			if (!currentDialog) return;
			if (e.key === "Escape") {
				if (onEscapeRef.current) {
					e.preventDefault();
					e.stopPropagation();
					onEscapeRef.current();
				}
				return;
			}
			if (e.key !== "Tab") return;
			const focusables = getFocusableElements(currentDialog);
			if (focusables.length === 0) {
				e.preventDefault();
				currentDialog.focus({ preventScroll: true });
				return;
			}
			const first = focusables[0]!;
			const last = focusables[focusables.length - 1]!;
			const active = document.activeElement;
			if (e.shiftKey) {
				if (active === first || active === currentDialog || !currentDialog.contains(active)) {
					e.preventDefault();
					last.focus({ preventScroll: true });
				}
			} else if (active === last || !currentDialog.contains(active)) {
				e.preventDefault();
				first.focus({ preventScroll: true });
			}
		};

		window.addEventListener("keydown", onKeyDown, capture);
		return () => {
			window.removeEventListener("keydown", onKeyDown, capture);
			const currentDialog = dialogRef.current;
			if (shouldRestoreRef.current && !shouldRestoreRef.current(currentDialog)) return;
			if (previous && previous.isConnected && "focus" in previous && typeof previous.focus === "function") {
				(previous as HTMLElement).focus({ preventScroll: true });
			}
		};
	}, [dialogRef, open, capture]);
}
