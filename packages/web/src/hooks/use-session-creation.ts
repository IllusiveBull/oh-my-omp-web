import type { GatewaySessionInfo, MachineSummary, SessionBackend } from "@omp-web/protocol";
import { useLayoutEffect, useRef, useState } from "react";
import type { Selection } from "../lib/environment";
import { loadPermissionModePreference, startSession } from "../lib/new-session";
import type { SessionRef } from "../lib/route";
import type { DaemonClient } from "../store/daemon-client";

interface Start {
	machine: MachineSummary;
	cwd: string;
	backend: SessionBackend;
	creationId: string;
	result: Promise<string | null>;
}

export function useSessionCreation(
	client: DaemonClient,
	sessions: Readonly<Record<string, readonly GatewaySessionInfo[]>>,
	selection: Selection,
	selected: SessionRef | null,
	accountsOpen: boolean,
	query: string,
	searching: boolean,
	onSelect: (ref: SessionRef) => void,
) {
	// Requests live independently of the list filter. Only the latest uninterrupted action owns navigation.
	const active = useRef(new Map<string, Start>());
	const uncertain = useRef(new Map<string, string>());
	const foreground = useRef<string | null>(null);
	const last = useRef<{ key: string; time: number } | null>(null);
	const [pending, setPending] = useState<Start[]>([]);
	const [failure, setFailure] = useState<{
		text: string;
		needsAuth: boolean;
		creationId: string;
		machine: string;
		cwd: string;
		backend: SessionBackend;
	} | null>(null);
	const leave = (): void => {
		foreground.current = null;
	};
	useLayoutEffect(() => {
		setFailure(null);
		window.addEventListener("hashchange", leave);
		return () => {
			leave();
			window.removeEventListener("hashchange", leave);
		};
	}, [
		selection.machine,
		selection.project,
		selection.worktree,
		selected?.machine,
		selected?.id,
		accountsOpen,
		query,
		searching,
	]);
	const lists = useRef(sessions);
	useLayoutEffect(() => {
		lists.current = sessions;
		for (const [k, id] of uncertain.current) {
			if (Object.values(sessions).some(rows => rows.some(s => s.creationId === id))) {
				uncertain.current.delete(k);
				setFailure(prev => (prev?.creationId === id ? null : prev));
			}
		}
	}, [sessions]);

	function create(
		machine: MachineSummary,
		cwd: string,
		backend: SessionBackend,
		command = false,
	): Promise<string | null> {
		const k = JSON.stringify([machine.id, cwd, backend]);
		const existing = active.current.get(k);
		if (existing) return existing.result;
		const time = performance.now();
		if (last.current?.key === k && time - last.current.time < 400) return Promise.resolve(null);
		last.current = { key: k, time };
		// getRandomValues also works on LAN HTTP origins, unlike randomUUID.
		const creationId =
			uncertain.current.get(k) ??
			Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join("");
		foreground.current = creationId;
		setFailure(null);
		const hash = globalThis.location?.hash;
		const mode =
			backend === "antigravity"
				? loadPermissionModePreference(typeof localStorage === "undefined" ? undefined : localStorage)
				: undefined;
		const result = startSession(client, machine.id, cwd, creationId, backend, mode).then(answer => {
			active.current.delete(k);
			setPending([...active.current.values()]);
			const follow = foreground.current === creationId && globalThis.location?.hash === hash;
			uncertain.current.delete(k);
			if (!answer.ok) {
				if (last.current?.key === k) last.current = null;
				if (lists.current[machine.id]?.some(s => s.creationId === creationId)) return null;
				// A transport error may hide a successful create. A definitive refusal releases the key on the daemon.
				uncertain.current.set(k, creationId);
				if (follow && !command)
					setFailure({
						text: answer.error,
						needsAuth: answer.code === "auth_required",
						creationId,
						machine: machine.id,
						cwd,
						backend,
					});
				return answer.error;
			}
			if (follow) onSelect({ machine: machine.id, id: answer.id });
			return null;
		});
		active.current.set(k, { machine, cwd, backend, creationId, result });
		setPending([...active.current.values()]);
		return result;
	}
	return {
		create,
		leave,
		failure,
		dismissFailure: (): void => setFailure(null),
		busy: (machine: string, cwd: string, backend: SessionBackend) =>
			pending.some(p => p.machine.id === machine && p.cwd === cwd && p.backend === backend),
		// The daemon publishes the real row before acknowledging the request.
		starting: pending.filter(p => !sessions[p.machine.id]?.some(s => s.creationId === p.creationId)),
	};
}
