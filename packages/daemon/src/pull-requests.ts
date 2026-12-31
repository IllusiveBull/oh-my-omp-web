import { homedir } from "node:os";
import {
	MAX_FAILED_CHECKS,
	parsePullRequestUrl,
	type PullRequestChecks,
	type PullRequestMerge,
	type PullRequestRef,
	type PullRequestReport,
	type PullRequestState,
	type PullRequestStatus,
} from "@omp-web/protocol";

// ---------------------------------------------------------------------------
// Noticing the pull request an agent opens
// ---------------------------------------------------------------------------

/** `gh pr create` where a shell runs it: not in a quoted string or a comment. */
const SHELL_CREATE = /(?:^|[\n;&|(]|\b(?:then|do|else)\s|\b\w+=\S*\s)\s*gh\s+pr\s+(?:create|new)\b/;
/** The same inside code that runs commands (`sh("gh pr create …")`, `["gh", "pr", "create"]`). */
const CODE_CREATE = /\bgh["',\s]+pr["',\s]+(?:create|new)\b/;

/** Whether a tool call with these arguments opens a pull request (a shell command, code, or omp's `github` tool). */
export function opensPullRequest(args: unknown): boolean {
	if (typeof args !== "object" || args === null) return false;
	if ("op" in args && args.op === "pr_create") return true;
	if ("command" in args && typeof args.command === "string") return SHELL_CREATE.test(args.command);
	if ("CommandLine" in args && typeof args.CommandLine === "string") return SHELL_CREATE.test(args.CommandLine);
	return "code" in args && typeof args.code === "string" && CODE_CREATE.test(args.code);
}

/** The text blocks of a tool result. */
function resultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (typeof result !== "object" || result === null || !("content" in result) || !Array.isArray(result.content))
		return "";
	return result.content
		.map((block: unknown) =>
			typeof block === "object" && block !== null && "text" in block && typeof block.text === "string"
				? block.text
				: "",
		)
		.join("\n");
}

/**
 * The pull requests a creating call reported, in order. `gh` prints the address of each on a line of its own (also when
 * the branch already has one); without such a line the only one mentioned counts, and several are ambiguous: none.
 */
export function createdPullRequests(result: unknown): string[] {
	const text = resultText(result);
	const printed = new Set(
		text.split("\n").flatMap(line => parsePullRequestUrl(line.replace(/^\s*URL:/i, ""))?.url ?? []),
	);
	if (printed.size > 0) return [...printed];
	const mentioned = new Set(
		(text.match(/https:\/\/[^\s"'<>()[\]]+/g) ?? []).flatMap(url => parsePullRequestUrl(url)?.url ?? []),
	);
	return mentioned.size === 1 ? [...mentioned] : [];
}

// ---------------------------------------------------------------------------
// Reading pull requests with gh
// ---------------------------------------------------------------------------

export interface GhResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs `gh <args>`; throws when it cannot be started. */
export type RunGh = (args: readonly string[], env: Record<string, string | undefined>) => Promise<GhResult>;

const GH_TIMEOUT_MS = 30_000;

export const runGh: RunGh = async (args, env) => {
	const proc = Bun.spawn(["gh", ...args], {
		cwd: homedir(),
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: GH_TIMEOUT_MS,
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
};

const FIELDS = `title state isDraft reviewDecision mergeable mergeStateStatus headRefOid changedFiles additions deletions
commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage} nodes{__typename
... on CheckRun{name status conclusion startedAt checkSuite{workflowRun{event workflow{name}}}}
... on StatusContext{context state}}}}}}}`;

/** Pull requests per query. */
const BATCH = 20;

interface CheckNode {
	__typename: string;
	name?: string;
	status?: string;
	conclusion?: string | null;
	startedAt?: string | null;
	checkSuite?: { workflowRun: { event: string; workflow: { name: string } } | null } | null;
	context?: string;
	state?: string;
}

interface PullRequestNode {
	title: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	isDraft: boolean;
	reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
	mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
	mergeStateStatus: string;
	headRefOid: string;
	changedFiles: number;
	additions: number;
	deletions: number;
	commits: {
		nodes: {
			commit: {
				statusCheckRollup: {
					state: string;
					/** GitHub lists a check it could not return as null. */
					contexts: { pageInfo: { hasNextPage: boolean }; nodes: (CheckNode | null)[] };
				} | null;
			};
		}[];
	};
}

interface QueryResponse {
	data?: Record<string, { pullRequest: PullRequestNode | null } | null> | null;
	errors?: { message: string; path?: (string | number)[] }[];
}

type Outcome = "pass" | "fail" | "pending" | "cancel";

/** GitHub's check conclusions and commit status states. */
const OUTCOMES: Record<string, Outcome> = {
	SUCCESS: "pass",
	NEUTRAL: "pass",
	SKIPPED: "pass",
	CANCELLED: "cancel",
	STALE: "pending",
	PENDING: "pending",
	EXPECTED: "pending",
	FAILURE: "fail",
	ERROR: "fail",
	TIMED_OUT: "fail",
	ACTION_REQUIRED: "fail",
	STARTUP_FAILURE: "fail",
};

function checksOf(node: PullRequestNode): { checks: PullRequestChecks; failed: string[] } {
	const rollup = node.commits.nodes[0]?.commit.statusCheckRollup;
	if (!rollup) return { checks: "none", failed: [] };
	// A check that was started again on the same commit is listed once per start: the newest counts, as in `gh pr checks`.
	const latest = new Map<string, { label: string; startedAt: string; outcome: Outcome }>();
	let incomplete = rollup.contexts.pageInfo.hasNextPage;
	for (const check of rollup.contexts.nodes) {
		if (!check) {
			incomplete = true;
			continue;
		}
		const run = check.checkSuite?.workflowRun;
		const name = check.name ?? check.context ?? "";
		const label = run ? `${run.workflow.name} / ${name}` : name;
		const key = `${check.__typename}\0${label}\0${run?.event ?? ""}`;
		const startedAt = check.startedAt ?? "";
		const outcome =
			check.__typename === "CheckRun" && check.status !== "COMPLETED"
				? "pending"
				: (OUTCOMES[check.conclusion ?? check.state ?? ""] ?? "pending");
		const known = latest.get(key);
		if (!known || startedAt >= known.startedAt) latest.set(key, { label, startedAt, outcome });
	}
	const all = [...latest.values()];
	// Checks past the first page, and ones listed as null, are only known through GitHub's own summary.
	const rest = incomplete ? OUTCOMES[rollup.state] : undefined;
	const has = (outcome: Outcome): boolean => rest === outcome || all.some(check => check.outcome === outcome);
	return {
		checks: has("fail")
			? "failing"
			: has("pending")
				? "pending"
				: has("cancel")
					? "cancelled"
					: all.length > 0 || rest === "pass"
						? "passing"
						: "none",
		failed: [...new Set(all.filter(c => c.outcome === "fail").map(c => c.label))].slice(0, MAX_FAILED_CHECKS),
	};
}

const STATES: Record<PullRequestNode["state"], PullRequestState> = { OPEN: "open", CLOSED: "closed", MERGED: "merged" };
const REVIEWS = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "required" } as const;

function mergeOf(node: PullRequestNode): PullRequestMerge {
	if (node.mergeable === "CONFLICTING") return "conflicting";
	if (node.mergeable === "UNKNOWN" || node.mergeStateStatus === "UNKNOWN") return "unknown";
	if (node.mergeStateStatus === "BEHIND") return "behind";
	return node.mergeStateStatus === "BLOCKED" ? "blocked" : "clean";
}

function statusOf(node: PullRequestNode): PullRequestStatus {
	return {
		title: node.title,
		state: node.state === "OPEN" && node.isDraft ? "draft" : STATES[node.state],
		...checksOf(node),
		review: node.reviewDecision ? REVIEWS[node.reviewDecision] : "none",
		merge: mergeOf(node),
		changes: { files: node.changedFiles, added: node.additions, removed: node.deletions },
		head: node.headRefOid,
	};
}

/**
 * gh's environment for `host`. A linked address may name any host, and gh sends `GH_ENTERPRISE_TOKEN` to whichever one it
 * is asked for: that token is only left in for the host the user configured (`GH_HOST`). Hosts signed in to with
 * `gh auth login` need none.
 */
function ghEnv(host: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		GH_PROMPT_DISABLED: "1",
		GH_NO_UPDATE_NOTIFIER: "1",
		NO_COLOR: "1",
	};
	if (process.env.GH_HOST?.toLowerCase() !== host) {
		delete env.GH_ENTERPRISE_TOKEN;
		delete env.GITHUB_ENTERPRISE_TOKEN;
	}
	return env;
}

/** Reads pull requests of one host in one request. */
async function readBatch(run: RunGh, host: string, refs: readonly PullRequestRef[]): Promise<PullRequestReport[]> {
	const fail = (error: string): PullRequestReport[] => refs.map(({ url }) => ({ url, error }));
	const query = `query{${refs
		.map(
			(ref, i) =>
				`p${i}:repository(owner:${JSON.stringify(ref.owner)},name:${JSON.stringify(ref.repo)}){pullRequest(number:${ref.number}){${FIELDS}}}`,
		)
		.join("\n")}}`;
	let result: GhResult;
	try {
		result = await run(["api", "graphql", "--hostname", host, "-f", `query=${query}`], ghEnv(host));
	} catch {
		return fail("GitHub CLI (gh) is not installed on this machine");
	}
	let response: QueryResponse;
	try {
		// gh exits with 1 when any part of the query failed, and still prints what the rest returned.
		response = JSON.parse(result.stdout) as QueryResponse;
	} catch {
		return fail(result.stderr.trim().split("\n")[0]?.slice(0, 300) || `gh exited with code ${result.code}`);
	}
	return refs.map(({ url }, i) => {
		const node = response.data?.[`p${i}`]?.pullRequest;
		if (node) {
			try {
				return { url, status: statusOf(node) };
			} catch (error) {
				// An answer of an unexpected shape costs this pull request its status, not the daemon its life.
				const reason = error instanceof Error ? error.message : String(error);
				return { url, error: `cannot read GitHub's answer: ${reason}`.slice(0, 300) };
			}
		}
		const error = response.errors?.find(e => e.path === undefined || e.path[0] === `p${i}`)?.message;
		return { url, error: error?.slice(0, 300) ?? "pull request not found" };
	});
}

const DEFAULT_INTERVAL_MS = 60_000;

/** Reads the watched pull requests now and then every interval, and reports every read. */
export class PullRequestWatcher {
	readonly #run: RunGh;
	readonly #intervalMs: number;
	#watched = new Map<string, PullRequestRef>();
	/** Added since the last read: they do not wait for the next interval. */
	#fresh = false;
	#reading = false;
	#timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly report: (report: PullRequestReport) => void,
		options: { run?: RunGh; intervalMs?: number } = {},
	) {
		this.#run = options.run ?? runGh;
		this.#intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
	}

	/** Replaces what is watched. */
	watch(urls: Iterable<string>): void {
		const next = new Map<string, PullRequestRef>();
		for (const url of urls) {
			const ref = parsePullRequestUrl(url);
			if (!ref) continue;
			next.set(ref.url, ref);
			if (!this.#watched.has(ref.url)) this.#fresh = true;
		}
		this.#watched = next;
		if (next.size === 0) {
			clearTimeout(this.#timer ?? undefined);
			this.#timer = null;
			this.#fresh = false;
		} else if (this.#fresh && !this.#reading) void this.#read();
	}

	async #read(): Promise<void> {
		clearTimeout(this.#timer ?? undefined);
		this.#timer = null;
		this.#reading = true;
		try {
			do {
				this.#fresh = false;
				const hosts = new Map<string, PullRequestRef[]>();
				for (const ref of this.#watched.values()) hosts.set(ref.host, [...(hosts.get(ref.host) ?? []), ref]);
				for (const [host, refs] of hosts) {
					for (let at = 0; at < refs.length; at += BATCH) {
						for (const report of await readBatch(this.#run, host, refs.slice(at, at + BATCH))) {
							if (this.#watched.has(report.url)) this.report(report);
						}
					}
				}
			} while (this.#fresh);
		} finally {
			this.#reading = false;
		}
		if (this.#watched.size > 0) this.#timer = setTimeout(() => void this.#read(), this.#intervalMs);
	}
}
