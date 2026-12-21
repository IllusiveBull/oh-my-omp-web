import { existsSync } from "node:fs";
import { AuthStorage, type UsageReport } from "@oh-my-pi/pi-ai";
import type { OmpUsageAck } from "@omp-web/protocol";
import { parseUsageResponse } from "./broker-usage";
import type { ActiveBroker } from "./env-broker";
import { localAgentDbPath } from "./migration";

type UsageFetch = (url: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 30_000;

export interface OmpUsageProbeOptions {
	/** Active broker config of this machine, when one is configured (local or gateway). */
	broker?: () => ActiveBroker | null;
	/** Path to omp's local `agent.db` (default: `localAgentDbPath()`). */
	dbPath?: string;
	fetch?: UsageFetch;
	now?: () => number;
	timeoutMs?: number;
	/** Test seam: replaces reading local `agent.db` via `AuthStorage`. */
	readLocalReports?: (signal: AbortSignal) => Promise<UsageReport[] | null>;
}

/**
 * Fetches omp provider usage reports (Claude, Codex, Copilot, …) for this machine: from its configured broker's
 * `/v1/usage` when present, otherwise directly from its local `agent.db` via upstream's `AuthStorage.usage.reports()`.
 * Concurrent callers share one in-flight probe; `AuthStorage` itself caches per-credential probes for 5 minutes.
 */
export class OmpUsageProbe {
	readonly #broker: () => ActiveBroker | null;
	readonly #dbPath: string;
	readonly #fetch: UsageFetch;
	readonly #now: () => number;
	readonly #timeoutMs: number;
	readonly #readLocalReports: ((signal: AbortSignal) => Promise<UsageReport[] | null>) | undefined;
	#storage: Promise<AuthStorage> | null = null;
	#inFlight: Promise<OmpUsageAck> | null = null;
	#disposed = false;

	constructor(options: OmpUsageProbeOptions = {}) {
		this.#broker = options.broker ?? (() => null);
		this.#dbPath = options.dbPath ?? localAgentDbPath();
		this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
		this.#now = options.now ?? Date.now;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#readLocalReports = options.readLocalReports;
	}

	probe(): Promise<OmpUsageAck> {
		if (this.#disposed) return Promise.resolve({ generatedAt: this.#now(), reports: [] });
		this.#inFlight ??= this.#probe().finally(() => {
			this.#inFlight = null;
		});
		return this.#inFlight;
	}

	dispose(): void {
		this.#disposed = true;
		const storage = this.#storage;
		this.#storage = null;
		if (storage) {
			void storage.then(
				s => s.close(),
				() => {},
			);
		}
	}

	async #probe(): Promise<OmpUsageAck> {
		const active = this.#broker();
		if (active) return this.#probeBroker(active);
		return this.#probeLocal();
	}

	async #probeBroker(broker: ActiveBroker): Promise<OmpUsageAck> {
		const response = await this.#fetch(`${broker.url}/v1/usage`, {
			headers: { authorization: `Bearer ${broker.token}` },
			signal: AbortSignal.timeout(this.#timeoutMs),
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new Error(`the broker answered HTTP ${response.status} to /v1/usage`);
		}
		const parsed = parseUsageResponse(await response.json());
		return { generatedAt: parsed.generatedAt, reports: parsed.reports };
	}

	async #probeLocal(): Promise<OmpUsageAck> {
		const signal = AbortSignal.timeout(this.#timeoutMs);
		let rawReports: UsageReport[] | null;
		if (this.#readLocalReports) {
			rawReports = await this.#readLocalReports(signal);
		} else {
			if (!existsSync(this.#dbPath)) return { generatedAt: this.#now(), reports: [] };
			const storage = await this.#getStorage();
			try {
				await storage.credentials.reload();
			} catch (error) {
				this.#resetStorage();
				throw error;
			}
			rawReports = await storage.usage.reports({ background: true, signal });
		}
		const generatedAt = this.#now();
		const parsed = parseUsageResponse({ generatedAt, reports: rawReports ?? [] });
		return { generatedAt: parsed.generatedAt, reports: parsed.reports };
	}

	#getStorage(): Promise<AuthStorage> {
		if (!this.#storage) {
			this.#storage = AuthStorage.create(this.#dbPath).catch(error => {
				this.#storage = null;
				throw error;
			});
		}
		return this.#storage;
	}

	#resetStorage(): void {
		const storage = this.#storage;
		this.#storage = null;
		if (storage) {
			void storage.then(
				s => s.close(),
				() => {},
			);
		}
	}
}
