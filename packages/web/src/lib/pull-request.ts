import {
	isPullRequestOver,
	parsePullRequestUrl,
	type PullRequestLink,
	type PullRequestStatus,
} from "@omp-web/protocol";

export type PullRequestTone = "ok" | "warn" | "err" | "merged" | "closed" | "muted";

/** `#123`. */
export const pullRequestNumber = (link: PullRequestLink): string => `#${parsePullRequestUrl(link.url)?.number ?? "?"}`;

const CHECKS_TEXT = {
	none: "No checks",
	pending: "Checks running",
	passing: "Checks passed",
	failing: "Checks failed",
	cancelled: "Checks cancelled",
} as const;

const REVIEW_TEXT = {
	none: null,
	required: "Review required",
	approved: "Approved",
	changes_requested: "Changes requested",
} as const;

const MERGE_TEXT = { conflicting: "Merge conflicts", behind: "Behind base branch", blocked: "Merge blocked" } as const;

/** What keeps an open pull request from being merged, unless its draft, checks or review state already says so. */
function mergeProblem({ state, checks, review, merge }: PullRequestStatus): keyof typeof MERGE_TEXT | null {
	if (merge === "conflicting" || merge === "behind") return merge;
	const explained =
		state === "draft" ||
		(checks !== "passing" && checks !== "none") ||
		review === "required" ||
		review === "changes_requested";
	return merge === "blocked" && !explained ? merge : null;
}

const STATE_TEXT = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" } as const;

/** What needs saying about a pull request, in a line; a merged or closed one needs no more than that. */
export function pullRequestSummary(link: PullRequestLink): string {
	const { status } = link;
	if (!status) return link.error ? "Not read" : "Reading…";
	const state = STATE_TEXT[status.state];
	if (status.state === "merged" || status.state === "closed") return state;
	const problem = mergeProblem(status);
	return [state, problem && MERGE_TEXT[problem], CHECKS_TEXT[status.checks], REVIEW_TEXT[status.review]]
		.filter(Boolean)
		.join(", ");
}

/** The worst thing about a pull request that is still open; merged and closed ones have a tone of their own. */
export function pullRequestTone({ status }: PullRequestLink): PullRequestTone {
	if (!status) return "muted";
	if (status.state === "merged" || status.state === "closed") return status.state;
	const problem = mergeProblem(status);
	if (problem === "conflicting" || status.checks === "failing" || status.review === "changes_requested") return "err";
	if (problem || status.checks === "pending" || status.checks === "cancelled") return "warn";
	return status.checks === "passing" ? "ok" : "muted";
}

const badgeRank = (link: PullRequestLink): number =>
	pullRequestTone(link) === "err" ? 0 : isPullRequestOver(link) ? 2 : 1;

/**
 * Links (oldest first) in the order badges show them, so that what is cut off matters least: the ones that need work, the
 * other open ones, then merged and closed ones; the newest first within each.
 */
export const badgeOrder = (links: readonly PullRequestLink[]): PullRequestLink[] =>
	links.toReversed().sort((a, b) => badgeRank(a) - badgeRank(b));
