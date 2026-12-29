import type { MachineSummary } from "@omp-web/protocol";
import { type ReactNode, useEffect, useState } from "react";
import { describeMachineBroker } from "../lib/accounts";
import type { ConnectionPhase } from "../store/daemon-client";

/** A reconnect normally takes well under this, and catches up on what was missed: not worth interrupting the user. */
const DISCONNECTED_GRACE_MS = 3_000;

/** True once the page has been visible and without a connection for `graceMs`; time spent in the background is not counted. */
function useDisconnectedFor(disconnected: boolean, graceMs: number): boolean {
	const [overdue, setOverdue] = useState(false);
	useEffect(() => {
		if (!disconnected) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const restart = (): void => {
			clearTimeout(timer);
			setOverdue(false);
			if (document.visibilityState === "visible") timer = setTimeout(() => setOverdue(true), graceMs);
		};
		restart();
		document.addEventListener("visibilitychange", restart);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", restart);
			setOverdue(false);
		};
	}, [disconnected, graceMs]);
	return disconnected && overdue;
}

interface Props {
	phase: ConnectionPhase;
	/** Test seam. */
	graceMs?: number;
	/** The machine being looked at (the open session's, else the selected one): its omp warnings are shown. */
	machine: MachineSummary | undefined;
}

export function Banners({ phase, machine, graceMs = DISCONNECTED_GRACE_MS }: Props): ReactNode {
	const disconnected = useDisconnectedFor(phase !== "open", graceMs);
	const broker = machine ? describeMachineBroker(machine.broker, machine.name) : null;
	return (
		<>
			{disconnected && (
				<div className="banner banner--warn" role="status">
					{phase === "connecting" ? "Connecting to the gateway…" : "Connection lost — reconnecting…"}
				</div>
			)}
			{machine?.omp.versionMismatch && (
				<div className="banner banner--info" role="status">
					{machine.name}: installed omp {machine.omp.version} differs from the version omp-web was built against (
					{machine.omp.expectedVersion}). Behaviour may drift.
				</div>
			)}
			{machine?.online && broker && broker.tone !== "ok" && (
				<div
					className={`banner banner--${broker.tone === "bad" ? "warn" : "info"}`}
					role="status"
					data-banner="broker"
					data-broker-state={machine.broker?.state}
				>
					{broker.text}
				</div>
			)}
			{machine?.leaseWarnings.map(warning => (
				<div key={warning} className="banner banner--warn" role="status">
					{machine.name}: session ownership checks may be unreliable: {warning}
				</div>
			))}
		</>
	);
}
