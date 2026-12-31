/**
 * Pull requests linked to a session's thread. The gateway owns the links (they follow the thread across machines); the
 * daemon of the machine the session lives on notices the ones the agent opens and reads their state with its own `gh`.
 */

export type PullRequestState = "open" | "draft" | "merged" | "closed";
/** `cancelled`: nothing failed or still runs, but at least one check was cancelled. */
export type PullRequestChecks = "none" | "pending" | "passing" | "failing" | "cancelled";
export type PullRequestReview = "none" | "required" | "approved" | "changes_requested";
/**
 * Whether it can be merged into its base. `behind`: the base requires it to be up to date first; `blocked`: a rule of the
 * base is not met; `unknown`: GitHub is still working it out.
 */
export type PullRequestMerge = "unknown" | "clean" | "behind" | "blocked" | "conflicting";

export interface PullRequestStatus {
	title: string;
	state: PullRequestState;
	checks: PullRequestChecks;
	/** Names of the failed checks (`workflow / job`), at most {@link MAX_FAILED_CHECKS}. */
	failed: string[];
	review: PullRequestReview;
	/** Absent from daemons that do not read it yet. */
	merge?: PullRequestMerge;
	/** Size of its diff. Absent from daemons that do not read it yet. */
	changes?: { files: number; added: number; removed: number };
	/** Head commit the checks ran on. */
	head: string;
}

export interface PullRequestLink {
	/** Canonical URL (see {@link parsePullRequestUrl}); identifies the pull request. */
	url: string;
	/** Absent until a machine has read it. */
	status?: PullRequestStatus;
	/** Why the last read failed; `status` is then the last one that worked. */
	error?: string;
}

/** What one read of a pull request gave. */
export type PullRequestReport = { url: string } & ({ status: PullRequestStatus } | { error: string });

export const MAX_FAILED_CHECKS = 10;

export interface PullRequestRef {
	url: string;
	host: string;
	owner: string;
	repo: string;
	number: number;
}

const PULL_REQUEST_URL =
	/^https:\/\/([a-z0-9][a-z0-9.-]*)\/([a-z0-9][a-z0-9_-]*)\/([a-z0-9._-]+)\/pull\/([1-9]\d{0,9})(?:[/?#]\S*)?$/i;

/** A pull request page's address on GitHub (or a GitHub Enterprise host), sub-pages included; null for anything else. */
export function parsePullRequestUrl(text: string): PullRequestRef | null {
	const match = PULL_REQUEST_URL.exec(text.trim());
	if (!match) return null;
	const [host, owner, repo, number] = [match[1]!.toLowerCase(), match[2]!, match[3]!, Number(match[4])];
	return { url: `https://${host}/${owner}/${repo}/pull/${number}`, host, owner, repo, number };
}

/** Merged and closed pull requests are not read any more. */
export const isPullRequestOver = (link: PullRequestLink): boolean =>
	link.status?.state === "merged" || link.status?.state === "closed";

/** Links a pull request to the session's thread, or removes the link. The gateway handles both. */
export interface PullRequestMessage {
	t: "pr.link" | "pr.unlink";
	reqId: string;
	m: string;
	sessionId: string;
	/** Canonical once parsed. */
	url: string;
}
