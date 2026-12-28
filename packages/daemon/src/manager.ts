import { rm, stat } from "node:fs/promises";
import { SessionManager as OmpSessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type {
	AckErrorCode,
	AntigravityAuthLoginAck,
	AntigravityAuthStatusAck,
	AntigravityUsageAck,
	ModelRolesWire,
	OmpSettingWire,
	OmpThemeWire,
	PermissionMode,
	SessionBackend,
	SessionInfo,
} from "@omp-web/protocol";
import {
	AntigravityAcpSource,
	AntigravityAuthError,
	authenticateAntigravity,
	probeAntigravityAuth,
	refreshAntigravityAuth,
} from "./antigravity-acp";
import type { AntigravityBinary } from "./antigravity-binary";
import { findAntigravityConversationDb } from "./antigravity-db";
import {
	type AntigravitySessionRegistry,
	findAntigravityBrainDir,
	scanAntigravityConversations,
} from "./antigravity-sessions";
import { AntigravityUsageProbe } from "./antigravity-usage";
import { settledState, type SettledState, type SettledStateOptions } from "./cache-facts";
import { removeSessionCopy } from "./handoff-session";
import { probeLeases, type LeaseReport } from "./lease";
import { ompConfigRunner, ompModelRoles, type ModelRoleStore } from "./model-roles";
import { ompSettings, type SettingsStore } from "./omp-settings";
import { ompTheme } from "./omp-theme";
import { closeRunTime, type OpenSession, OpenSessions, type RunTime } from "./open-sessions";
import { MemoryOwnedSessions, type OwnedSessions } from "./owned";
import { OmpRpcSource } from "./omp-source";
import { UnregisteredDirectory } from "./projects";
import type { RpcSource } from "./rpc-source";
import { HostedSession } from "./session";
import type { SessionHandle } from "./session-channel";
import { scanConversations, type Conversation } from "./session-index";
import { type HistoryMatcher, searchConversations } from "./session-search";
import { conversationInfo, StoredSession } from "./stored-session";

/** A failure the UI reacts to specially (see `AckErrorCode`). */
export class SessionActionError extends Error {
	constructor(
		message: string,
		readonly code?: AckErrorCode,
	) {
		super(message);
	}
}

export interface SessionSpec {
	cwd: string;
	/** Agent backend (`omp` by default, or `antigravity` via `agy acp`). */
	backend?: SessionBackend;
	/** `provider/modelId`; new sessions only (a resumed or forked session keeps its own). */
	model?: string;
	/** Session file to open with `omp --resume`, or Antigravity session ID for ACP `session/load`. */
	resume?: string;
	/** Session file to copy into a new session with `omp --fork`. */
	fork?: string;
	/** Optional local transcript path for Antigravity history seeding on resume. */
	transcriptPath?: string;
	/** Optional persisted title override for Antigravity sessions. */
	initialTitle?: string;
	/** Optional initial permission approval mode for Antigravity sessions (`ask`, `edits`, `auto`). */
	permissionMode?: PermissionMode;
}

/** How many omp processes {@link SessionManager.reopenSessions} starts at a time. */
const REOPEN_CONCURRENCY = 3;

/**
 * A continued run cut off again within this time is not continued once more: it may be what takes the daemon down (a
 * crash, or a run that restarts the daemon), and would do so forever.
 */
const CONTINUE_AGAIN_AFTER_MS = 60_000;

/** Ids other than `info.id` that name a hosted session's conversation. */
function aliasesOf(info: SessionInfo, conversation: Conversation | undefined): string[] {
	const ids = new Set([info.sessionId, ...(conversation?.memberIds ?? [])]);
	ids.delete(info.id);
	return [...ids];
}

export interface AntigravityManagerOptions {
	/** Resolved `agy` binary (null/undefined when unavailable on this machine). */
	binary?: AntigravityBinary | null;
	/** Preferred ACP `authenticate` methodId. */
	authMethod?: string;
	/** Default ACP execution mode id (`default`, `accept-edits`, `auto`, `plan`, …). */
	mode?: string;
	/** Default client-side permission approval policy (`ask`, `edits`, `auto`). */
	permissionMode?: PermissionMode;
	/** Optional custom Antigravity brain directory (`--antigravity-session-dir`). */
	sessionDir?: string;
	/** Daemon-side metadata registry for Antigravity sessions. */
	registry?: AntigravitySessionRegistry;
	/** Test seam: replaces scanning local Antigravity brain directories. */
	scan?: () => Conversation[];
	/** Test seam: replaces probing ACP auth methods. */
	probeAuth?: () => Promise<AntigravityAuthStatusAck>;
	/** Test seam: replaces invoking ACP `authenticate`. */
	authenticate?: (methodId: string) => Promise<AntigravityAuthLoginAck>;
	/** Test seam: replaces probing Antigravity subscription quota limits. */
	probeUsage?: () => Promise<AntigravityUsageAck>;
}

export interface ManagerOptions {
	ompPath: string;
	/** Optional Antigravity ACP backend configuration. */
	antigravity?: AntigravityManagerOptions;
	/** omp's `--session-dir`: one flat directory for all sessions. Default: omp's per-project buckets under its agent dir. */
	sessionDir?: string;
	/**
	 * Decides where an omp process may be started: resolves a requested cwd to the canonical directory the child runs in,
	 * or throws when it is not allowed (see `ProjectRegistry.resolveCwd`). Applies to create, resume and fork.
	 */
	resolveCwd: (cwd: string, confirmedTakeover?: boolean) => Promise<string>;
	/** The set of sessions this daemon owns (default: in memory; the daemon passes one that survives restarts). */
	owned?: OwnedSessions;
	/** The hosted sessions, for the next run to host again (default: in memory; the daemon passes one that is a file). */
	open?: OpenSessions;
	/** Environment added to every omp child (read at spawn time): the credential broker's URL and token. */
	childEnv?: () => Record<string, string>;
	/**
	 * Called with the error of a failed omp start; may return a clearer one (e.g. naming an unreachable credential
	 * broker, which makes omp fail at startup when it has no cached snapshot). Return null to keep the original.
	 */
	explainSpawnError?: (error: Error) => Error | null;
	/** Test seam: replaces spawning `omp`. The returned source must already be started. */
	createSource?: (spec: SessionSpec) => Promise<RpcSource>;
	/** Test seam: replaces `omp session lease --json`. */
	probeLeases?: (ids: readonly string[]) => Promise<LeaseReport>;
	/** Test seam: replaces `omp config` for the settings menu. */
	settings?: SettingsStore;
	/** Test seam: replaces `omp config` for the model roles. */
	modelRoles?: ModelRoleStore;
	/** Test seam: replaces `omp config get <key>` (theme names; goal continuation modes, as seen from a session's `cwd`). */
	readSetting?: (key: string, cwd?: string) => Promise<unknown>;
	/** Test seam: replaces omp's rename of a session file nobody has loaded. Returns the stored title, or null when refused. */
	renameStored?: (path: string, title: string, cwd: string) => Promise<string | null>;
	/** Test seam: replaces deleting a stored omp session file from disk. */
	deleteStored?: (path: string) => Promise<void>;
	/** Ids of the sessions whose recorded prompts match a query, best first (omp's prompt history). Default: none. */
	historyMatcher?: HistoryMatcher;
}

/**
 * Owns the sessions this daemon hosts and the index of every conversation on disk, and resolves what a client asks
 * for: a session id may name a hosted session or any file of a stored conversation.
 */
export class SessionManager {
	readonly #hosted = new Map<string, HostedSession>();
	readonly #stored = new Map<string, StoredSession>();
	readonly #opening = new Map<string, Promise<StoredSession>>();
	/** Ids of sessions this daemon created, forked or took over with confirmation: no further takeover confirmation. */
	readonly #owned: OwnedSessions;
	/** What is hosted, plus what the previous run hosted and {@link reopenSessions} has not settled yet. */
	readonly #open: OpenSessions;
	/** Stored conversations being hosted right now, by conversation id: a second request joins instead of starting a second omp. */
	readonly #reopening = new Map<string, Promise<HostedSession>>();
	/** When {@link reopenSessions} last continued a session's run, by session id. */
	readonly #continuedAt = new Map<string, number>();
	#closing = false;
	/** Session ids an environment switch is working on, by operation id: clients may not drive them meanwhile. */
	readonly #reserved = new Map<string, Set<string>>();
	/** One promise per user action, from dispatch until failure or unhosting. */
	readonly #creating = new Map<string, Promise<HostedSession>>();
	readonly #hostedListeners = new Set<(session: HostedSession) => void>();
	readonly #changeListeners = new Set<() => void>();
	readonly #replacedListeners = new Set<(ids: string[]) => void>();
	#conversations: Conversation[] = [];
	#held = new Set<string>();
	#refreshing: Promise<void> | null = null;
	#poll: ReturnType<typeof setInterval> | null = null;
	#probeFailure = "";

	readonly #roles: ModelRoleStore;
	readonly #settings: SettingsStore;
	readonly #readSetting: (key: string, cwd?: string) => Promise<unknown>;
	readonly #antigravityUsage: AntigravityUsageProbe;
	#themeCache: { value: OmpThemeWire; expiresAt: number } | null = null;
	#themeInflight: Promise<OmpThemeWire> | null = null;

	constructor(private readonly options: ManagerOptions) {
		this.#owned = options.owned ?? new MemoryOwnedSessions();
		this.#open = options.open ?? new OpenSessions();
		const config = ompConfigRunner(options.ompPath, () => options.childEnv?.() ?? {});
		this.#roles = options.modelRoles ?? ompModelRoles(config);
		this.#settings = options.settings ?? ompSettings(config);
		this.#readSetting =
			options.readSetting ??
			(async (key, cwd = process.cwd()) => {
				const result = await config(["get", key], cwd);
				return typeof result === "object" && result !== null && "value" in result ? result.value : undefined;
			});
		const agy = options.antigravity;
		this.#antigravityUsage = new AntigravityUsageProbe({
			authMethod: agy?.authMethod,
			refreshAuth: agy?.authenticate
				? async () => {
						await agy.authenticate!(agy.authMethod ?? "oauth-personal");
					}
				: agy?.binary
					? async () => {
							await refreshAntigravityAuth(agy.binary!, { configuredMethod: agy.authMethod });
						}
					: undefined,
		});
	}

	/** Configured Antigravity brain root (`--antigravity-session-dir`), when overridden. */
	get antigravitySessionDir(): string | undefined {
		return this.options.antigravity?.sessionDir;
	}

	/** Queries ACP authentication methods advertised by this machine's Antigravity CLI. */
	antigravityAuthStatus(): Promise<AntigravityAuthStatusAck> {
		const agy = this.options.antigravity;
		if (agy?.probeAuth) return agy.probeAuth();
		return probeAntigravityAuth(agy?.binary, { configuredMethod: agy?.authMethod });
	}

	/** Invokes ACP `authenticate` with `methodId` on this machine's Antigravity CLI. */
	async antigravityAuthLogin(methodId: string): Promise<AntigravityAuthLoginAck> {
		const agy = this.options.antigravity;
		this.#antigravityUsage.clear();
		if (agy?.authenticate) return agy.authenticate(methodId);
		if (!agy?.binary) {
			throw new Error("Antigravity (`agy`) is not available on this machine (install `agy` or pass --antigravity).");
		}
		return authenticateAntigravity(agy.binary, methodId);
	}

	/** Probes Antigravity subscription quota limits using this machine's stored Antigravity sign-in. */
	antigravityUsage(): Promise<AntigravityUsageAck> {
		const agy = this.options.antigravity;
		if (agy?.probeUsage) return agy.probeUsage();
		return this.#antigravityUsage.probe();
	}

	/** The colours of omp's configured dark and light themes (cached briefly to avoid spawning `omp config` on every switch). */
	theme(): Promise<OmpThemeWire> {
		if (this.#themeCache && Date.now() < this.#themeCache.expiresAt) return Promise.resolve(this.#themeCache.value);
		if (this.#themeInflight) return this.#themeInflight;
		const pending = ompTheme(this.#readSetting)
			.then(value => {
				this.#themeCache = { value, expiresAt: Date.now() + 30_000 };
				return value;
			})
			.finally(() => {
				if (this.#themeInflight === pending) this.#themeInflight = null;
			});
		this.#themeInflight = pending;
		return pending;
	}

	/** Keep session presets out of the shared config cache and the global role editor. */
	async roles(id: string): Promise<ModelRolesWire> {
		const session = this.get(id);
		if (!session.capabilities.roles) return { roles: [], cycle: [] };
		const [config, quickSelectors, preset] = await Promise.all([
			this.#roles.read(session.info.cwd),
			session.quickSelectors(),
			session.modelPreset(),
		]);
		return {
			...config,
			...(quickSelectors ? { quickSelectors } : {}),
			...(preset ? { preset } : {}),
		};
	}

	/**
	 * Sets or clears a model role in omp's global settings, or in model preset `preset`; a warning when the session's
	 * project overrides it, or when the session keeps an unsaved edit of the role over that preset.
	 */
	async setRole(id: string, role: string, selector: string | null, preset?: string): Promise<string | undefined> {
		const session = this.get(id);
		if (!session.capabilities.roles) throw new Error("This session backend does not use omp model roles.");
		if (preset === undefined) return this.#roles.write(session.info.cwd, role, selector);
		const warning = await this.#roles.writePresetRole(session.info.cwd, preset, role, selector);
		if (warning !== undefined) return warning;
		const current = await session.modelPreset();
		if (current?.name === preset && current.edits && Object.hasOwn(current.edits, role)) {
			return `Saved to preset ${preset}, but this session keeps its own unsaved ${role} (${current.edits[role] ?? "unset"}); switch to ${preset} again to drop the session's edits.`;
		}
		return undefined;
	}

	/** Replaces a `retry.fallbackChains` entry in omp's global settings; a warning when the session's project overrides it. */
	setFallbackChain(id: string, key: string, chain: string[]): Promise<string | undefined> {
		const session = this.get(id);
		if (!session.capabilities.roles) {
			return Promise.reject(new Error("This session backend does not use omp model roles."));
		}
		return this.#roles.writeFallbackChain(session.info.cwd, key, chain);
	}

	/** omp's settings menu as the session's directory sees it. */
	settings(id: string): Promise<OmpSettingWire[]> {
		return this.#settings.list(this.#settingsCwd(id));
	}

	/** Writes one of its settings to omp's global settings (null removes it); running omp processes pick it up themselves. */
	async setSetting(id: string, key: string, value: string | null): Promise<{ value?: unknown; warning?: string }> {
		return await this.#settings.write(this.#settingsCwd(id), key, value);
	}

	#settingsCwd(id: string): string {
		const session = this.get(id);
		if (session.backend !== "omp") throw new Error("This session backend does not use omp's settings.");
		return session.info.cwd;
	}

	/** Fires when this daemon starts hosting a session (created, resumed or forked). Returns the unsubscribe. */
	onHosted(listener: (session: HostedSession) => void): () => void {
		this.#hostedListeners.add(listener);
		return () => this.#hostedListeners.delete(listener);
	}

	/** Every omp session file of every indexed conversation (older copies included) with the conversation's last activity. */
	conversationFiles(): { sessionId: string; path: string; modifiedAt: number }[] {
		return this.#conversations
			.filter(c => c.backend !== "antigravity")
			.flatMap(c =>
				c.memberIds.map((sessionId, i) => ({ sessionId, path: c.memberPaths[i]!, modifiedAt: c.modifiedAt })),
			);
	}

	/** Fires when the session list or any session's info (phase, model, title, access) changes. Returns the unsubscribe. */
	onChange(listener: () => void): () => void {
		this.#changeListeners.add(listener);
		return () => this.#changeListeners.delete(listener);
	}

	/** Fires with the ids whose session object changed identity (stored <-> hosted): subscribers must resubscribe. */
	onReplaced(listener: (ids: string[]) => void): () => void {
		this.#replacedListeners.add(listener);
		return () => this.#replacedListeners.delete(listener);
	}

	#changed(): void {
		for (const l of this.#changeListeners) l();
	}

	#replaced(ids: string[]): void {
		for (const l of this.#replacedListeners) l(ids);
	}

	#accessOf(conversation: Conversation): "free" | "held" {
		return conversation.memberIds.some(id => this.#held.has(id)) ? "held" : "free";
	}

	#conversationOf(id: string): Conversation | undefined {
		return this.#conversations.find(c => c.memberIds.includes(id));
	}

	#hostedFor(id: string, conversation: Conversation | undefined): HostedSession | undefined {
		const direct = this.#hosted.get(id);
		if (direct) return direct;
		if (!conversation) return undefined;
		for (const session of this.#hosted.values()) {
			if (
				conversation.memberIds.includes(session.info.id) ||
				conversation.memberIds.includes(session.info.sessionId)
			) {
				return session;
			}
		}
		return undefined;
	}

	/** Hosted sessions plus the stored conversations they do not cover, newest activity first. */
	list(): SessionInfo[] {
		const infos: SessionInfo[] = [];
		const covered = new Set<string>();
		for (const session of this.#hosted.values()) {
			const conversation = this.#conversationOf(session.info.id) ?? this.#conversationOf(session.info.sessionId);
			infos.push(
				conversation
					? {
							...session.info,
							title: session.info.title ?? conversation.title,
							preview: conversation.preview,
							createdAt: conversation.createdAt,
							files: conversation.files,
							aliases: aliasesOf(session.info, conversation),
						}
					: {
							...session.info,
							aliases: aliasesOf(session.info, undefined),
						},
			);
			if (conversation) covered.add(conversation.id);
		}
		for (const conversation of this.#conversations) {
			if (!covered.has(conversation.id)) infos.push(conversationInfo(conversation, this.#accessOf(conversation)));
		}
		return infos.toSorted((a, b) => b.modifiedAt - a.modifiedAt);
	}

	/**
	 * Ids of the indexed conversations matching `query`, best first: omp's resume-picker ranking over each
	 * conversation's text, with the ones whose recorded prompts match leading (see `searchConversations`).
	 */
	searchSessions(query: string): Promise<string[]> {
		return searchConversations(this.#conversations, query, this.options.historyMatcher);
	}

	/** Rescans the session store and the lease state; broadcasts when the list changed. Concurrent calls share one scan. */
	refresh(): Promise<void> {
		this.#refreshing ??= this.#refresh().finally(() => {
			this.#refreshing = null;
		});
		return this.#refreshing;
	}

	async #refresh(): Promise<void> {
		const before = JSON.stringify(this.list());
		const ompConversations = await scanConversations(this.options.sessionDir);
		try {
			const { held, unknown } = await this.#probe(ompConversations.flatMap(c => c.memberIds));
			this.#held = held;
			for (const id of unknown) this.#held.add(id);
			this.#probeFailure = "";
		} catch (error) {
			// Keep the previous answer; a failed probe is never read as "free" by resume (it probes again and refuses).
			const message = error instanceof Error ? error.message : String(error);
			if (message !== this.#probeFailure) console.warn(`omp-webd: lease probe failed: ${message}`);
			this.#probeFailure = message;
		}
		const agyOpts = this.options.antigravity;
		const agyConversations = agyOpts
			? agyOpts.scan
				? agyOpts.scan()
				: scanAntigravityConversations({
						sessionDir: agyOpts.sessionDir,
						registry: agyOpts.registry,
					})
			: [];
		const conversations = [...ompConversations, ...agyConversations].toSorted((a, b) => b.modifiedAt - a.modifiedAt);
		this.#conversations = conversations;
		await this.#refreshStored();
		if (JSON.stringify(this.list()) !== before) this.#changed();
	}

	async #refreshStored(): Promise<void> {
		for (const [key, stored] of Array.from(this.#stored)) {
			const conversation = this.#conversationOf(key);
			if (!conversation || stored.listenerCount === 0) {
				this.#stored.delete(key);
				continue;
			}
			stored.update(conversation, this.#accessOf(conversation));
			if (conversation.id !== key) {
				this.#stored.delete(key);
				this.#stored.set(conversation.id, stored);
			}
			await stored.refresh().catch(error => {
				console.warn(
					`omp-webd: reading ${conversation.path} failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		}
	}

	/** Rescans every `intervalMs` while `demand()` is true (somebody is looking), so TUI activity and lease changes show up. */
	startPolling(intervalMs: number, demand: () => boolean): void {
		this.#poll ??= setInterval(() => {
			if (demand()) void this.refresh().catch(error => console.warn(`omp-webd: session scan failed: ${error}`));
		}, intervalMs);
	}

	#probe(ids: readonly string[]): Promise<LeaseReport> {
		return this.options.probeLeases ? this.options.probeLeases(ids) : probeLeases(this.options.ompPath, ids);
	}

	/** The hosted session `id` names (commands need one; stored sessions are read-only until resumed). */
	get(id: string): HostedSession {
		const hosted = this.#hostedFor(id, this.#conversationOf(id));
		if (hosted) return hosted;
		if (this.#conversationOf(id)) throw new Error("session is not running in omp-web: take it over (resume) first");
		throw new Error(`unknown session: ${id}`);
	}

	/** What a client can subscribe to under `id`: the hosted session, else the stored conversation read from disk. */
	async view(id: string): Promise<SessionHandle> {
		let conversation = this.#conversationOf(id);
		const hosted = this.#hostedFor(id, conversation);
		if (hosted) return hosted;
		if (!conversation) {
			await this.refresh();
			conversation = this.#conversationOf(id);
			const late = this.#hostedFor(id, conversation);
			if (late) return late;
		}
		if (!conversation) throw new Error(`unknown session: ${id}`);
		const cached = this.#stored.get(conversation.id);
		if (cached) return cached;
		const key = conversation.id;
		let opening = this.#opening.get(key);
		if (!opening) {
			const target = conversation;
			opening = StoredSession.open({ conversation: target, access: this.#accessOf(target) })
				.then(stored => {
					this.#stored.set(key, stored);
					return stored;
				})
				.finally(() => this.#opening.delete(key));
			this.#opening.set(key, opening);
		}
		return opening;
	}

	/**
	 * Even an empty session may have a client-side draft. Only retries of the same creation may reuse it.
	 */
	create(
		cwd: string,
		model?: string,
		backend?: SessionBackend,
		permissionMode?: PermissionMode,
		creationId?: string,
	): Promise<HostedSession> {
		const spec = { cwd, model, backend, permissionMode };
		if (creationId === undefined) return this.#spawn(spec);
		const existing = this.#creating.get(creationId);
		if (existing) return existing;
		const pending = this.#spawn(spec, [], false, creationId).catch(error => {
			this.#creating.delete(creationId);
			throw error;
		});
		this.#creating.set(creationId, pending);
		return pending;
	}

	/**
	 * Takes over a stored conversation with `omp --resume`. Order of the gates: a held lease refuses (read-only, nothing to
	 * confirm); a failed probe refuses (fail closed); a conversation this daemon never owned needs `confirm` because an
	 * idle TUI that resumed it holds no lease yet and would fork the conversation on its next write.
	 * A hosted session whose process died is dropped and its file resumed in a new process.
	 */
	async resume(id: string, confirm: boolean): Promise<HostedSession> {
		let conversation = this.#conversationOf(id);
		if (!conversation) {
			await this.refresh();
			conversation = this.#conversationOf(id);
		}
		const existing = this.#hostedFor(id, conversation);
		if (existing && existing.info.phase !== "closed") return existing;
		if (existing) {
			// #spawn returns the hosted session with the resumed id, so the dead one must be gone first.
			this.#unhost(existing.id);
			await existing.close().catch(() => {});
			this.#changed();
			if (!conversation) {
				const file = existing.info.file;
				if (!file) throw new Error("this session ended before omp wrote it to disk; there is nothing to resume");
				return this.#spawn({ cwd: existing.info.cwd, resume: file }, [existing.id]);
			}
		}
		if (!conversation) throw new Error(`unknown session: ${id}`);
		const reopening = this.#reopening.get(conversation.id);
		if (reopening) return reopening;
		if (conversation.backend === "antigravity") return this.#reopen(conversation);
		if (await this.leaseHeld(conversation.memberIds)) {
			throw new SessionActionError(
				"This session is open in another omp process (its ownership lease is held), so it stays read-only here until that process exits.",
				"held",
			);
		}
		let cwd: string;
		try {
			cwd = await this.options.resolveCwd(conversation.cwd, confirm);
		} catch (error) {
			if (!(error instanceof UnregisteredDirectory) || confirm) throw error;
			throw new SessionActionError(
				`Taking over will register "${error.path}" as a project, enabling file browsing, sessions and terminals there. Continuing in an idle terminal may split the conversation. Register and take over?`,
				"confirm_takeover",
			);
		}
		if (!confirm && !conversation.memberIds.some(memberId => this.#owned.has(memberId))) {
			throw new SessionActionError(
				"This session was not created by omp-web. If it is open and idle in a terminal, that terminal and omp-web would each continue it on their next message, splitting the conversation into two files. Confirm to take it over.",
				"confirm_takeover",
			);
		}
		return this.#reopen(conversation, { cwd });
	}

	/** Hosts a stored conversation in a new process; `cwd`, when given, went through `resolveCwd` already. */
	#reopen(
		conversation: Conversation,
		options: { cwd?: string; permissionMode?: PermissionMode } = {},
	): Promise<HostedSession> {
		const running = this.#reopening.get(conversation.id);
		if (running) return running;
		const agy = conversation.backend === "antigravity";
		if (agy && !conversation.cwd) {
			return Promise.reject(
				new Error(
					"This Antigravity session has no recorded project directory, so it can only be viewed read-only.",
				),
			);
		}
		const cwd = options.cwd ?? conversation.cwd;
		const spec: SessionSpec = agy
			? {
					cwd,
					backend: "antigravity",
					resume: conversation.id,
					transcriptPath: conversation.path || undefined,
					initialTitle: conversation.title,
					permissionMode: options.permissionMode,
				}
			: { cwd, resume: conversation.path };
		const recorded = this.#open
			.list()
			.find(
				({ id, sessionId }) => conversation.memberIds.includes(id) || conversation.memberIds.includes(sessionId),
			);
		const pending = this.#spawn(
			spec,
			conversation.memberIds,
			options.cwd !== undefined,
			undefined,
			conversation.modifiedAt,
			recorded && this.#timeBefore(recorded, conversation)?.time,
		).finally(() => this.#reopening.delete(conversation.id));
		this.#reopening.set(conversation.id, pending);
		return pending;
	}

	/** The time a session had worked when the previous daemon ended; after a kill, its last activity is the best known end. */
	#timeBefore({ time, stoppedAt }: OpenSession, conversation: Conversation) {
		return time && closeRunTime(time, stoppedAt ?? conversation.modifiedAt);
	}

	/**
	 * Hosts the sessions again that were open when the previous daemon ended, however it ended, and continues the runs
	 * that were in progress. A session that fails to start stays recorded for the next restart.
	 * `leaseWaitMs`: how long to wait for the previous run's omp to let go of a session; whoever holds it after that is
	 * somebody else, and the session is left to them.
	 */
	async reopenSessions({ leaseWaitMs = 30_000, leasePollMs = 1_000 } = {}): Promise<void> {
		const sessions = this.#open.list().filter(session => !this.#hosted.has(session.id));
		if (sessions.length === 0) return;
		await this.refresh();
		const deadline = Date.now() + leaseWaitMs;
		const queue = sessions.values();
		const work = async (): Promise<void> => {
			for (const session of queue) {
				await this.#reopenRecorded(session, deadline, leasePollMs).catch(error => {
					if (this.#closing) return;
					const reason = error instanceof Error ? error.message : String(error);
					console.warn(`omp-webd: session ${session.sessionId} was not reopened: ${reason}`);
				});
			}
		};
		await Promise.all(Array.from({ length: REOPEN_CONCURRENCY }, work));
	}

	async #reopenRecorded(recorded: OpenSession, deadline: number, pollMs: number): Promise<void> {
		// Gone from the record: resumed under its new id, or deleted, by a client meanwhile.
		while (!this.#closing && this.#open.get(recorded.id)) {
			const conversation = this.#conversationOf(recorded.sessionId) ?? this.#conversationOf(recorded.id);
			if (this.#hostedFor(recorded.id, conversation)) return;
			// A session that never got a message has no file: nothing to reopen.
			if (!conversation) return this.#open.delete(recorded.id);
			if (conversation.backend === "antigravity" || !(await this.leaseHeld(conversation.memberIds))) {
				// The probe took a moment: a client may have resumed or deleted the session.
				if (this.#closing || !this.#open.get(recorded.id)) return;
				if (this.#hostedFor(recorded.id, conversation)) return;
				const session = await this.#reopen(conversation, { permissionMode: recorded.permissionMode });
				if (session.id !== recorded.id) this.#open.delete(recorded.id);
				if (recorded.running) {
					const interruptedMs = this.#timeBefore(recorded, conversation)?.interruptedMs;
					await this.#continueRun(session, recorded.continuedAt, interruptedMs);
				}
				return;
			}
			if (Date.now() >= deadline) return this.#open.delete(recorded.id);
			await Bun.sleep(pollMs);
		}
	}

	async #continueRun(
		session: HostedSession,
		continuedAt: number | undefined,
		interruptedMs: number | undefined,
	): Promise<void> {
		const now = Date.now();
		if (continuedAt !== undefined && now - continuedAt < CONTINUE_AGAIN_AFTER_MS) {
			session.warn(
				"The daemon stopped again right after this run was continued, so it was not continued a second time. Send a message to go on.",
			);
			return;
		}
		this.#continuedAt.set(session.id, now);
		try {
			await session.continueRun(interruptedMs);
		} catch (error) {
			if (this.#closing) return;
			const reason = error instanceof Error ? error.message : String(error);
			session.warn(`The run the daemon's restart cut off could not be continued: ${reason}`);
		}
	}

	/** Records a session, once hosted, for the next run. One an environment switch works on is not: the switch settles it. */
	#remember(session: HostedSession): void {
		// Shutting down ends the runs: what was running before that is what counts.
		if (this.#closing || this.#hosted.get(session.id) !== session) return;
		if (this.isReserved(session.id) !== undefined) return this.#open.delete(session.id);
		const { permissionMode, runTime } = session;
		const running = session.info.phase === "working";
		// The continued run ended: the next one is the user's.
		if (!running && this.#open.get(session.id)?.running) this.#continuedAt.delete(session.id);
		const continuedAt = this.#continuedAt.get(session.id);
		this.#open.set({
			id: session.id,
			sessionId: session.info.sessionId,
			...(permissionMode ? { permissionMode } : {}),
			...(Object.keys(this.options.childEnv?.() ?? {}).length > 0 ? { broker: true } : {}),
			...(running ? { running } : {}),
			...(running && continuedAt !== undefined ? { continuedAt } : {}),
			...(runTime ? { time: runTime } : {}),
		});
	}

	/** Copies a session into a new hosted session (`omp --fork`). The source is only read, so a held one can be forked. */
	async fork(id: string): Promise<HostedSession> {
		let conversation = this.#conversationOf(id);
		if (!conversation && !this.#hosted.has(id)) {
			await this.refresh();
			conversation = this.#conversationOf(id);
		}
		const hosted = this.#hostedFor(id, conversation);
		let source: { cwd: string; file: string | undefined };
		if (hosted) {
			if (!hosted.capabilities.fork) throw new Error("Antigravity sessions cannot be forked.");
			if (hosted.info.phase !== "idle") throw new Error("a session can only be forked while it is idle");
			source = { cwd: hosted.info.cwd, file: hosted.info.file };
		} else if (conversation) {
			if (conversation.backend === "antigravity") throw new Error("Antigravity sessions cannot be forked.");
			source = { cwd: conversation.cwd, file: conversation.path };
		} else {
			throw new Error(`unknown session: ${id}`);
		}
		if (!source.file) throw new Error("this session has not been written to disk yet; there is nothing to fork");
		return this.#spawn({ cwd: source.cwd, fork: source.file });
	}

	/** Renames a hosted session through its omp process, a stored one by rewriting its title slot (refused while another process holds it). */
	async rename(id: string, title: string): Promise<void> {
		const conversation = this.#conversationOf(id);
		const hosted = this.#hostedFor(id, conversation);
		if (hosted) {
			await hosted.rename(title);
			return;
		}
		if (!conversation) throw new Error(`unknown session: ${id}`);
		if (conversation.backend === "antigravity") {
			const registry = this.options.antigravity?.registry;
			if (!registry) throw new Error("Antigravity session renaming is not configured on this daemon.");
			registry.rename(conversation.id, title, {
				cwd: conversation.cwd,
				transcriptPath: conversation.path || undefined,
			});
			await this.refresh();
			return;
		}
		const rename =
			this.options.renameStored ?? ((path, name, cwd) => OmpSessionManager.renameSessionTitle(path, name, { cwd }));
		// The installed CLI may still use pre-19.5 file leases that the vendored session manager cannot see.
		if (
			(await this.leaseHeld(conversation.memberIds)) ||
			(await rename(conversation.path, title, conversation.cwd)) === null
		) {
			throw new SessionActionError(
				"The session is in use by another omp process or no longer available, so it cannot be renamed.",
				"held",
			);
		}
		await this.refresh();
	}

	async #spawn(
		requested: SessionSpec,
		replaces: string[] = [],
		cwdAlreadyResolved = false,
		creationId?: string,
		/** The stored conversation's last activity: hosting it again is not one. */
		modifiedAt?: number,
		/** The time worked before a daemon restart. */
		runTime?: RunTime,
	): Promise<HostedSession> {
		const spec = cwdAlreadyResolved ? requested : { ...requested, cwd: await this.options.resolveCwd(requested.cwd) };
		const info = await stat(spec.cwd).catch(() => null);
		if (!info?.isDirectory()) throw new Error(`cwd is not a directory: ${spec.cwd}`);
		const source = await this.#createSource(spec).catch((error: unknown) => {
			if (error instanceof AntigravityAuthError) throw new SessionActionError(error.message, "auth_required");
			const original = error instanceof Error ? error : new Error(String(error));
			throw this.options.explainSpawnError?.(original) ?? original;
		});
		let session: HostedSession;
		try {
			session = await HostedSession.attach({
				source,
				cwd: spec.cwd,
				runTime,
				onInfoChange: changed => {
					this.#remember(changed);
					this.#changed();
				},
				goalContinuesOverRpc: async () => {
					const modes = await this.#readSetting("goal.continuationModes", spec.cwd);
					return Array.isArray(modes) && modes.includes("rpc");
				},
			});
		} catch (error) {
			await source.stop();
			throw error;
		}
		if (this.#closing) {
			await session.close();
			throw new Error("the daemon is shutting down");
		}
		const existing = this.#hosted.get(session.id);
		if (existing) {
			// omp opened a session this daemon already hosts (e.g. a resume that resolved to the same newest copy).
			await session.close();
			if (creationId !== undefined) throw new Error("New session returned an already hosted session id");
			return existing;
		}
		if (creationId !== undefined) session.info.creationId = creationId;
		if (modifiedAt !== undefined) session.info.modifiedAt = modifiedAt;
		this.#hosted.set(session.id, session);
		this.#owned.add(session.id);
		this.#remember(session);
		for (const id of replaces) {
			this.#stored.delete(id);
			if (id !== session.id) this.#open.delete(id);
		}
		for (const listener of this.#hostedListeners) listener(session);
		this.#changed();
		this.#replaced([session.id, ...replaces]);
		return session;
	}

	async #createSource(spec: SessionSpec): Promise<RpcSource> {
		if (this.options.createSource) return this.options.createSource(spec);
		if (spec.backend === "antigravity") {
			const binary = this.options.antigravity?.binary;
			if (!binary) {
				throw new Error(
					"Antigravity (`agy`) is not available on this machine (install `agy` or pass --antigravity).",
				);
			}
			const registry = this.options.antigravity?.registry;
			const source = new AntigravityAcpSource({
				binaryPath: binary.path,
				args: binary.args,
				authMethod: this.options.antigravity?.authMethod,
				mode: this.options.antigravity?.mode,
				permissionMode: spec.permissionMode ?? this.options.antigravity?.permissionMode,
				cwd: spec.cwd,
				model: spec.model,
				resumeSessionId: spec.resume,
				transcriptPath: spec.transcriptPath,
				initialTitle: spec.initialTitle,
				onMetadata: patch => {
					registry?.upsert({
						...patch,
						transcriptPath: spec.transcriptPath,
					});
				},
			});
			await source.start();
			return source;
		}
		const source = new OmpRpcSource({
			ompPath: this.options.ompPath,
			cwd: spec.cwd,
			model: spec.model,
			resume: spec.resume,
			fork: spec.fork,
			sessionDir: this.options.sessionDir,
			env: this.options.childEnv?.(),
		});
		await source.start();
		return source;
	}

	/**
	 * Marks sessions as taken by an environment switch (`opId`): `isReserved` tells the client layer to refuse commands to
	 * them until `release`. Names any id of the conversation: its other ids and the hosted id are covered too.
	 */
	reserve(opId: string, ids: readonly string[]): void {
		const held = this.#reserved.get(opId) ?? new Set<string>();
		for (const id of ids) held.add(id);
		this.#reserved.set(opId, held);
		for (const session of this.#hosted.values()) this.#remember(session);
		this.#changed();
	}

	release(opId: string): void {
		if (!this.#reserved.delete(opId)) return;
		for (const session of this.#hosted.values()) this.#remember(session);
		this.#changed();
	}

	/** The operation that reserved the session `id` names (directly or through its conversation), if any. */
	isReserved(id: string): string | undefined {
		if (this.#reserved.size === 0) return undefined;
		const conversation = this.#conversationOf(id);
		const hosted = this.#hostedFor(id, conversation);
		const names = new Set([id, ...(conversation?.memberIds ?? [])]);
		if (hosted) {
			names.add(hosted.info.id);
			names.add(hosted.info.sessionId);
		}
		for (const [opId, held] of this.#reserved) for (const name of names) if (held.has(name)) return opId;
		return undefined;
	}

	/** The hosted session `id` names, without the "must be hosted" error `get` throws. */
	hosted(id: string): HostedSession | undefined {
		return this.#hostedFor(id, this.#conversationOf(id));
	}

	/** The indexed conversation containing the session file `path`, if any (for the environment switch's own bookkeeping). */
	conversationOfFile(path: string): Conversation | undefined {
		return this.#conversations.find(c => c.memberPaths.includes(path));
	}

	/** Starts a hosted copy of the session file `file` in `cwd` (`omp --fork`); the source is only read. */
	async forkFile(file: string, cwd: string): Promise<HostedSession> {
		return this.#spawn({ cwd, fork: file });
	}

	/** Starts a new hosted session for an environment switch whose source had no conversation yet. */
	async startFresh(cwd: string): Promise<HostedSession> {
		return this.#spawn({ cwd });
	}

	/**
	 * Hosts the stored session file `file` again after an environment switch stopped it and was rolled back. No takeover
	 * confirmation: this daemon owned it before; a held lease (somebody else took it meanwhile) refuses.
	 */
	async restoreHosted(file: string, cwd: string): Promise<HostedSession> {
		await this.refresh();
		const conversation = this.conversationOfFile(file);
		if (conversation && (await this.leaseHeld(conversation.memberIds))) {
			throw new SessionActionError(
				"Another omp process holds this session now, so it was not hosted again.",
				"held",
			);
		}
		return this.#spawn({ cwd, resume: file }, conversation?.memberIds ?? []);
	}

	/** Whether another omp process holds the lease of any of `ids`. Throws when the probe fails (never read as free). */
	async leaseHeld(ids: readonly string[]): Promise<boolean> {
		let report: LeaseReport;
		try {
			report = await this.#probe(ids);
		} catch (error) {
			throw new Error(
				`cannot tell whether another omp process owns this session: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (report.unknown.size > 0) {
			throw new Error("cannot tell whether another omp process owns this session: omp reported unknown ownership");
		}
		return report.held.size > 0;
	}

	/**
	 * A short-lived fork of `file` in `cwd`, only to read the `get_state` a fresh omp would report there (system prompt,
	 * tools): it is not hosted and not listed. It does write a session file (`state.sessionFile`): the caller deletes it.
	 */
	async probeFork(file: string, cwd: string, settle?: SettledStateOptions): Promise<SettledState> {
		const spec: SessionSpec = { cwd: await this.options.resolveCwd(cwd), fork: file };
		const source = await this.#createSource(spec).catch((error: unknown) => {
			if (error instanceof AntigravityAuthError) throw new SessionActionError(error.message, "auth_required");
			const original = error instanceof Error ? error : new Error(String(error));
			throw this.options.explainSpawnError?.(original) ?? original;
		});
		try {
			// omp rebuilds its prompt when MCP servers connect after startup: read it once it stopped changing.
			return await settledState(() => source.getState(), settle);
		} finally {
			await source.stop();
		}
	}

	/**
	 * Stops a hosted session and swaps it for its stored version in one step. The session stays listed as it was until
	 * the rescan found that version, and its viewers are handed over to it without being told it ended: either would
	 * otherwise flash a closed (error) state, or drop the row, in between.
	 */
	async close(id: string): Promise<void> {
		const session = this.#hosted.get(id);
		if (!session) throw new Error(`unknown session: ${id}`);
		await session.close(null);
		await this.refresh().catch(() => {});
		this.#unhost(id);
		this.#changed();
		const ids = [id, session.info.sessionId];
		// Nothing on disk takes over (a session that never wrote its file): its viewers learn it ended.
		if (!ids.some(name => this.#conversationOf(name))) session.ended("closed by user");
		this.#replaced(ids);
	}

	/**
	 * Stops a hosted session (if running) and permanently removes all of its transcript files from disk. Refused while
	 * another omp process holds the session's lease.
	 */
	async delete(id: string): Promise<void> {
		let conversation = this.#conversationOf(id);
		let hosted = this.#hostedFor(id, conversation);
		if (!hosted && !conversation) {
			await this.refresh();
			conversation = this.#conversationOf(id);
			hosted = this.#hostedFor(id, conversation);
		}
		if (!hosted && !conversation) throw new Error(`unknown session: ${id}`);
		const isAntigravity = hosted?.backend === "antigravity" || conversation?.backend === "antigravity";
		if (!hosted && conversation && !isAntigravity && (await this.leaseHeld(conversation.memberIds))) {
			throw new SessionActionError(
				"This session is open in another omp process (its ownership lease is held), so it cannot be deleted until that process exits.",
				"held",
			);
		}
		const ids = new Set<string>([
			id,
			...(conversation?.memberIds ?? []),
			...(hosted ? [hosted.id, hosted.info.sessionId] : []),
		]);
		const filePaths = new Set<string>(isAntigravity ? [] : (conversation?.memberPaths ?? []));
		if (!isAntigravity && hosted?.info.file) filePaths.add(hosted.info.file);
		const registry = this.options.antigravity?.registry;
		const transcriptPath =
			conversation?.path ||
			(hosted
				? (registry?.get(hosted.info.sessionId)?.transcriptPath ?? registry?.get(hosted.id)?.transcriptPath)
				: undefined);

		if (hosted) {
			await hosted.close(null);
			this.#unhost(hosted.id);
			if (!isAntigravity && hosted.info.file) filePaths.add(hosted.info.file);
		}

		if (isAntigravity) {
			for (const sid of ids) {
				registry?.delete(sid);
				const dbPath = findAntigravityConversationDb(sid, { transcriptPath });
				if (dbPath) {
					for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
						await rm(file, { force: true });
					}
				}
				const brainDir = findAntigravityBrainDir(sid, {
					sessionDir: this.options.antigravity?.sessionDir,
					transcriptPath,
				});
				if (brainDir) await rm(brainDir, { recursive: true, force: true });
			}
		} else {
			const remove =
				this.options.deleteStored ??
				(async (path: string) => {
					await removeSessionCopy(path, { removeEmptyBucket: !this.options.sessionDir });
				});
			for (const file of filePaths) {
				if (file) await remove(file);
			}
		}

		for (const sid of ids) {
			this.#stored.delete(sid);
			this.#open.delete(sid);
		}
		await this.refresh().catch(() => {});
		this.#changed();
		if (hosted) hosted.ended("deleted by user");
		this.#replaced([...ids]);
	}

	/**
	 * Freezes the record of open sessions and running runs, and hosts nothing more. Called as soon as the daemon is told
	 * to stop: a Ctrl-C reaches the omp processes too, and the runs it ends there must still count as cut off.
	 */
	beginShutdown(): void {
		if (this.#closing) return;
		this.#closing = true;
		const stoppedAt = Date.now();
		for (const id of this.#hosted.keys()) {
			const recorded = this.#open.get(id);
			if (recorded?.time?.activeSince !== undefined) this.#open.set({ ...recorded, stoppedAt });
		}
	}

	/** Stops every hosted session at daemon shutdown; they stay recorded as open, for the next run to host again. */
	async closeAll(): Promise<void> {
		this.beginShutdown();
		if (this.#poll) clearInterval(this.#poll);
		this.#poll = null;
		await Promise.all([...this.#hosted.values()].map(s => s.close().catch(() => {})));
		this.#hosted.clear();
		this.#creating.clear();
	}

	#unhost(id: string): void {
		const creationId = this.#hosted.get(id)?.info.creationId;
		if (creationId !== undefined) this.#creating.delete(creationId);
		this.#hosted.delete(id);
		this.#open.delete(id);
		this.#continuedAt.delete(id);
	}
}
