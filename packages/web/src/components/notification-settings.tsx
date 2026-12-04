import type { PushSubscriptionInfo } from "@omp-web/protocol";
import { Bell, BellOff } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { browserPushDeps, LABEL_MAX, PushSettings } from "../lib/push";
import { notificationSounds, type NotificationSound } from "../lib/notification-sound";
import { Moment } from "./moment";
import { IconButton } from "./ui/icon-button";

interface Props {
	/** Defaults to one wired to this browser; tests pass their own. */
	push?: PushSettings;
}

/** An on/off switch: a button with `role="switch"`, labelled by the `<label>` around it. */
function Switch({
	checked,
	disabled,
	className,
	onChange,
}: {
	checked: boolean;
	disabled?: boolean;
	className?: string;
	onChange(next: boolean): void;
}): ReactNode {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			className={className ? `switch ${className}` : "switch"}
			disabled={disabled}
			onClick={() => onChange(!checked)}
		>
			<span className="switch-thumb" />
		</button>
	);
}

/** A device the gateway notifies. This device has no Revoke: its push switch does the same. */
function Device({
	device,
	self,
	now,
	disabled,
	onRevoke,
}: {
	device: PushSubscriptionInfo;
	self: boolean;
	now: number;
	disabled: boolean;
	onRevoke(): void;
}): ReactNode {
	return (
		<li className="notif-device" data-subscription={device.id}>
			<span className="notif-label">{device.label}</span>
			{self && <span className="notif-this">this device</span>}
			<span className="notif-meta">
				added <Moment at={device.createdAt} now={now} /> ·{" "}
				{device.lastDeliveredAt === null ? (
					"no push yet"
				) : (
					<>
						last push <Moment at={device.lastDeliveredAt} now={now} />
					</>
				)}
			</span>
			{!self && (
				<button
					type="button"
					className="btn btn--small notif-revoke"
					aria-label={`Revoke ${device.label}`}
					disabled={disabled}
					onClick={onRevoke}
				>
					Revoke
				</button>
			)}
		</li>
	);
}

function SoundSettings(): ReactNode {
	const enabled = useSyncExternalStore(
		notificationSounds.subscribe,
		notificationSounds.getSnapshot,
		notificationSounds.getSnapshot,
	);
	const [error, setError] = useState<string | null>(null);
	const preview = async (kind: NotificationSound): Promise<void> => {
		setError(null);
		try {
			await notificationSounds.preview(kind);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	};
	return (
		<div className="notif-option notif-sounds">
			<label className="notif-row">
				<span className="notif-row-label">Sounds</span>
				<Switch
					className="notif-sound-toggle"
					checked={enabled}
					onChange={next => notificationSounds.setEnabled(next)}
				/>
			</label>
			<p className="notif-hint">
				Completion, errors and waiting for input in open sessions. Independent of push; interact with the page once
				to allow audio.
			</p>
			{enabled && (
				<div className="notif-tests" role="group" aria-label="Test sounds">
					<span className="notif-tests-label" aria-hidden="true">
						Test
					</span>
					<button
						type="button"
						className="btn btn--small btn--ghost"
						aria-label="Test completion"
						onClick={() => void preview("completion")}
					>
						Completion
					</button>
					<button
						type="button"
						className="btn btn--small btn--ghost"
						aria-label="Test error"
						onClick={() => void preview("error")}
					>
						Error
					</button>
					<button
						type="button"
						className="btn btn--small btn--ghost"
						aria-label="Test input"
						onClick={() => void preview("ask")}
					>
						Input
					</button>
				</div>
			)}
			{error && (
				<p className="notif-error form-error" role="alert">
					{error}
				</p>
			)}
		</div>
	);
}

/**
 * Web Push settings of this device, notification sounds, and the list of the devices the gateway notifies. Permission
 * is only asked for by turning push on; nothing happens on load but looking at the current state.
 */
export function NotificationSettings({ push }: Props): ReactNode {
	const [settings] = useState(() => push ?? new PushSettings(browserPushDeps()));
	const snapshot = useSyncExternalStore(settings.subscribe, settings.getSnapshot, settings.getSnapshot);
	const [label, setLabel] = useState("");
	useEffect(() => {
		void settings.refresh();
	}, [settings]);
	const now = Date.now();
	const on = snapshot.state === "on";
	const switchable = snapshot.ready && (on || snapshot.state === "off");

	return (
		<section className="notif" aria-label="Notifications">
			<h2 className="notif-title">Notifications</h2>
			<div className="notif-options">
				<div className="notif-option">
					<label className="notif-row">
						<span className="notif-row-label">Push on this device</span>
						<Switch
							className="notif-push-toggle"
							checked={on}
							disabled={!switchable || snapshot.busy}
							// Turning on asks for permission first thing, so it has to run in this click handler.
							onChange={next => void (next ? settings.enable(label) : settings.disable())}
						/>
					</label>
					{snapshot.ready && (
						<p className="notif-hint notif-status" data-state={snapshot.state} role="status">
							{on || snapshot.state === "off"
								? "A notification when a session finishes a turn or needs an answer, unless you are looking at it."
								: snapshot.reason}
						</p>
					)}
					{snapshot.state === "off" && snapshot.ready && (
						<label className="notif-device-field">
							Device name
							<input
								className="notif-device-name"
								name="device-label"
								value={label}
								onChange={e => setLabel(e.target.value)}
								onKeyDown={e => e.key === "Enter" && !snapshot.busy && void settings.enable(label)}
								placeholder={snapshot.defaultLabel}
								maxLength={LABEL_MAX}
								autoComplete="off"
							/>
						</label>
					)}
					{on && (
						<div className="notif-tests">
							<button
								type="button"
								className="btn btn--small btn--ghost notif-push-test"
								disabled={snapshot.busy}
								onClick={() => void settings.sendTest()}
							>
								Test notification
							</button>
						</div>
					)}
					{snapshot.notice && (
						<p className="notif-hint notif-notice" role="status">
							{snapshot.notice}
						</p>
					)}
					{snapshot.error && (
						<div className="notif-error form-error" role="alert">
							{snapshot.error}
						</div>
					)}
				</div>
				<SoundSettings />
			</div>
			{snapshot.devices.length > 0 && (
				<>
					<h3 className="notif-subtitle">Devices</h3>
					<ul className="notif-devices">
						{snapshot.devices.map(device => (
							<Device
								key={device.id}
								device={device}
								self={device.endpointHash === snapshot.self}
								now={now}
								disabled={snapshot.busy}
								onRevoke={() => void settings.revoke(device.id)}
							/>
						))}
					</ul>
				</>
			)}
		</section>
	);
}

function placePopover(trigger: HTMLElement, pop: HTMLElement): void {
	const rect = trigger.getBoundingClientRect();
	const vv = window.visualViewport;
	const vw = vv ? vv.width : window.innerWidth;
	const vh = vv ? vv.height : window.innerHeight;
	const vTop = vv ? vv.offsetTop : 0;
	const vLeft = vv ? vv.offsetLeft : 0;
	const popWidth = pop.offsetWidth || 300;
	const top = Math.max(vTop + 8, rect.bottom + 4);
	const left = Math.max(vLeft + 8, Math.min(rect.left, vLeft + vw - popWidth - 8));
	// The CSS width shrinks on narrow screens; clamp's minimum wins if 300px cannot fit.
	pop.style.top = `${top}px`;
	pop.style.left = `clamp(calc(8px + env(safe-area-inset-left)), ${left}px, calc(100vw - env(safe-area-inset-right) - ${popWidth + 8}px))`;
	pop.style.maxHeight = `min(480px, 70dvh, calc(${vTop + vh}px - ${top}px - env(safe-area-inset-bottom) - 8px))`;
}

/**
 * A bell in a corner of the sidebar: lit when this device gets notifications, struck through otherwise. Clicking it
 * opens the notification settings in a popover that closes on an outside click and Escape.
 */
export function NotificationBell({ push }: Props): ReactNode {
	const [settings] = useState(() => push ?? new PushSettings(browserPushDeps()));
	const snapshot = useSyncExternalStore(settings.subscribe, settings.getSnapshot, settings.getSnapshot);
	const [open, setOpen] = useState(false);
	const root = useRef<HTMLSpanElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const pop = useRef<HTMLDivElement>(null);
	useEffect(() => {
		void settings.refresh();
	}, [settings]);

	useEffect(() => {
		if (!open) return;
		const outside = (e: Event): void => {
			const target = e.target as Node | null;
			if (target && !root.current?.contains(target)) setOpen(false);
		};
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === "Escape") {
				setOpen(false);
				button.current?.focus();
			}
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	useLayoutEffect(() => {
		if (!open) return;
		const follow = (): void => {
			if (button.current && pop.current) placePopover(button.current, pop.current);
		};
		follow();
		window.addEventListener("resize", follow);
		// Capture: the scrolling element may be an ancestor (the sidebar), not the window.
		window.addEventListener("scroll", follow, true);
		const vv = window.visualViewport;
		vv?.addEventListener("resize", follow);
		vv?.addEventListener("scroll", follow);
		const resized = typeof ResizeObserver === "function" ? new ResizeObserver(follow) : undefined;
		if (pop.current) resized?.observe(pop.current);
		return () => {
			window.removeEventListener("resize", follow);
			window.removeEventListener("scroll", follow, true);
			vv?.removeEventListener("resize", follow);
			vv?.removeEventListener("scroll", follow);
			resized?.disconnect();
		};
	}, [open]);

	const on = snapshot.ready && snapshot.state === "on";
	const label = on ? "Notifications: on" : "Notifications: off";
	return (
		<span className="notif-bell" ref={root}>
			<IconButton
				ref={button}
				icon={on ? Bell : BellOff}
				label={label}
				className={`notif-bell-button${on ? " notif-bell-button--on" : ""}`}
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => setOpen(o => !o)}
			/>
			{open && (
				<div ref={pop} className="notif-pop" role="dialog" aria-label="Notifications">
					<NotificationSettings push={settings} />
				</div>
			)}
		</span>
	);
}
