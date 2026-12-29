/**
 * Liveness check for a WebSocket whose peer can vanish without a FIN (NAT timeout, a laptop lid, a pulled cable): the
 * kernel then keeps the connection "open" for minutes. Both ends of every long-lived link (browser <-> gateway,
 * gateway <-> daemon) run one {@link Heartbeat}: it sends {@link PING_FRAME} on an interval, answers the peer's ping
 * with {@link PONG_FRAME}, and declares the link dead when nothing at all (any frame counts) arrived for `timeoutMs`.
 *
 * The frames are fixed strings so the hot relay path can recognise them with one comparison instead of parsing.
 */
export const PING_FRAME = '{"t":"ping"}';
export const PONG_FRAME = '{"t":"pong"}';

export const HEARTBEAT_INTERVAL_MS = 10_000;
/** Silence after which a link is considered dead: it tolerates two lost pings. */
export const HEARTBEAT_TIMEOUT_MS = 25_000;
/** How long a {@link Heartbeat.probe} waits for any frame. */
export const HEARTBEAT_PROBE_MS = 5_000;

export interface HeartbeatOptions {
	/** Writes a frame to the peer. */
	send(frame: string): void;
	/** The link has been silent too long: close it (and reconnect, where the caller owns the dialing side). */
	onDead(): void;
	intervalMs?: number;
	timeoutMs?: number;
	probeMs?: number;
	/** Test seam. */
	now?: () => number;
}

export class Heartbeat {
	readonly #send: (frame: string) => void;
	readonly #onDead: () => void;
	readonly #intervalMs: number;
	readonly #timeoutMs: number;
	readonly #probeMs: number;
	readonly #now: () => number;
	#lastRx: number;
	#timer: ReturnType<typeof setInterval> | null = null;
	#probe: ReturnType<typeof setTimeout> | null = null;

	constructor(options: HeartbeatOptions) {
		this.#send = options.send;
		this.#onDead = options.onDead;
		this.#intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
		this.#timeoutMs = options.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
		this.#probeMs = options.probeMs ?? HEARTBEAT_PROBE_MS;
		this.#now = options.now ?? Date.now;
		this.#lastRx = this.#now();
	}

	/** Starts pinging; the silence clock starts now. */
	start(): void {
		this.#lastRx = this.#now();
		this.#timer ??= setInterval(() => this.tick(), this.#intervalMs);
	}

	stop(): void {
		clearInterval(this.#timer ?? undefined);
		this.#timer = null;
		this.#endProbe();
	}

	/**
	 * Checks the link now instead of at the next interval: pings, and declares it dead when no frame arrives within
	 * `probeMs`. For moments the link is likely to have died unnoticed (a page resumed, a network change). No-op while
	 * stopped or already probing.
	 */
	probe(): void {
		if (this.#timer === null || this.#probe !== null) return;
		this.#probe = setTimeout(() => {
			this.stop();
			this.#onDead();
		}, this.#probeMs);
		this.#send(PING_FRAME);
	}

	#endProbe(): void {
		if (this.#probe === null) return;
		clearTimeout(this.#probe);
		this.#probe = null;
	}

	/**
	 * Feed every inbound frame. Any frame proves the peer is alive; a ping is answered here. Returns true for the
	 * heartbeat's own frames, which the caller must not process further.
	 */
	receive(frame: string): boolean {
		this.#lastRx = this.#now();
		this.#endProbe();
		if (frame === PING_FRAME) {
			this.#send(PONG_FRAME);
			return true;
		}
		return frame === PONG_FRAME;
	}

	/** One interval step: declare the link dead after too much silence, else ping. Public for tests. */
	tick(): void {
		if (this.#now() - this.#lastRx > this.#timeoutMs) {
			this.stop();
			this.#onDead();
			return;
		}
		this.#send(PING_FRAME);
	}
}
