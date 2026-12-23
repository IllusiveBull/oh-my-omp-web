import { parsePullRequestUrl, type PullRequestLink } from "@omp-web/protocol";

export type PullRequestTone = "ok" | "warn" | "err" | "muted";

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

const STATE_TEXT = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" } as const;

/** What needs saying about a pull request, in a line; a merged or closed one needs no more than that. */
export function pullRequestSummary(link: PullRequestLink): string {
	const { status } = link;
	if (!status) return link.error ? "Not read" : "Reading…";
	const state = STATE_TEXT[status.state];
	if (status.state === "merged" || status.state === "closed") return state;
	return [state, CHECKS_TEXT[status.checks], REVIEW_TEXT[status.review]].filter(Boolean).join(", ");
}

/** The worst thing about a pull request that is still open. */
export function pullRequestTone({ status }: PullRequestLink): PullRequestTone {
	if (!status || status.state === "merged" || status.state === "closed") return "muted";
	if (status.checks === "failing" || status.review === "changes_requested") return "err";
	if (status.checks === "pending" || status.checks === "cancelled") return "warn";
	return status.checks === "passing" ? "ok" : "muted";
}
