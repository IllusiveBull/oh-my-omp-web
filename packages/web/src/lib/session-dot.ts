import type { GatewaySessionInfo, SessionAttention, SessionPhase } from "@omp-web/protocol";

/** The session's dot: what it waits on a human for, else its phase (herdr's blocked / working / idle). */
export type SessionDot = SessionAttention | SessionPhase;

export const DOT_LABEL: Record<SessionDot, string> = {
	input: "waiting for your answer",
	error: "stopped with an error",
	starting: "starting",
	working: "working",
	idle: "idle",
	closed: "closed",
	stored: "not running",
};

/** A machine's active sessions, counted per dot. */
export type DotCounts = Partial<Record<SessionDot, number>>;

/** Most urgent first: the order a machine's per-dot counts read in. */
export const DOT_ORDER: readonly SessionDot[] = ["input", "error", "working", "starting", "idle", "closed", "stored"];

export function sessionDot(s: GatewaySessionInfo): SessionDot {
	return s.attention ?? s.phase;
}
