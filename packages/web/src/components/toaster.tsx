import { X } from "lucide-react";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { type Toast, toasts } from "../lib/toasts";
import { IconButton } from "./ui/icon-button";

const TOAST_MS = 10_000;

/** The page's error toasts, newest last. Each leaves by its close button or after `durationMs`. */
export function Toaster({ durationMs = TOAST_MS }: { durationMs?: number }): ReactNode {
	const items = useSyncExternalStore(toasts.subscribe, toasts.getSnapshot);
	if (items.length === 0) return null;
	return (
		<div className="toasts">
			{items.map(toast => (
				<ToastCard key={toast.id} toast={toast} durationMs={durationMs} />
			))}
		</div>
	);
}

/** Its time stands still while the pointer or the focus is on it, so a long message can be read and copied. */
function ToastCard({ toast, durationMs }: { toast: Toast; durationMs: number }): ReactNode {
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const held = hovered || focused;
	useEffect(() => {
		if (held) return;
		const timer = setTimeout(() => toasts.dismiss(toast.id), durationMs);
		return () => clearTimeout(timer);
	}, [held, toast.id, durationMs]);
	return (
		<div
			className="toast"
			role="alert"
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			onFocus={() => setFocused(true)}
			onBlur={() => setFocused(false)}
		>
			<span className="toast-text">{toast.message}</span>
			<IconButton icon={X} small label="Dismiss" onClick={() => toasts.dismiss(toast.id)} />
		</div>
	);
}
