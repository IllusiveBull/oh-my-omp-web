import { describe, expect, test } from "bun:test";
import type { PullRequestLink, PullRequestStatus } from "@omp-web/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { PullRequestBadges } from "../src/components/pull-requests";
import { pullRequestSummary, pullRequestTone } from "../src/lib/pull-request";
import { parsePushPayload } from "../src/lib/push-message";
import { searchSessions } from "../src/lib/session-search";
import { gatewaySession } from "./fixtures";

const link = (number: number, status?: Partial<PullRequestStatus>): PullRequestLink => ({
	url: `https://github.com/acme/app/pull/${number}`,
	...(status && {
		status: {
			title: `Change ${number}`,
			state: "open",
			checks: "none",
			failed: [],
			review: "none",
			head: "a",
			...status,
		},
	}),
});

describe("linked pull requests", () => {
	test("an open one is as bad as its worst part; a merged or closed one is settled whatever its checks said", () => {
		expect(pullRequestTone(link(1, { checks: "passing", review: "changes_requested" }))).toBe("err");
		expect(pullRequestTone(link(1, { checks: "passing", review: "approved" }))).toBe("ok");
		expect(pullRequestTone(link(1, { state: "merged", checks: "failing" }))).toBe("merged");
		expect(pullRequestTone(link(1, { state: "closed", checks: "failing" }))).toBe("closed");
		expect(pullRequestSummary(link(1, { checks: "failing", review: "required" }))).toBe(
			"Open, Checks failed, Review required",
		);
		expect(pullRequestSummary(link(1, { state: "merged", checks: "failing" }))).toBe("Merged");
		expect(pullRequestSummary(link(1))).toBe("Reading…");
	});

	test("conflicts outweigh passed checks; a blocked merge is only mentioned when nothing else explains it", () => {
		const both = (status: Partial<PullRequestStatus>) => [
			pullRequestTone(link(1, status)),
			pullRequestSummary(link(1, status)),
		];
		expect(both({ checks: "passing", merge: "conflicting" })).toEqual([
			"err",
			"Open, Merge conflicts, Checks passed",
		]);
		expect(both({ checks: "passing", merge: "behind" })).toEqual(["warn", "Open, Behind base branch, Checks passed"]);
		expect(both({ checks: "passing", merge: "blocked" })).toEqual(["warn", "Open, Merge blocked, Checks passed"]);
		expect(both({ checks: "passing", merge: "blocked", review: "required" })).toEqual([
			"ok",
			"Open, Checks passed, Review required",
		]);
		expect(both({ state: "draft", checks: "passing", merge: "blocked" })).toEqual(["ok", "Draft, Checks passed"]);
		expect(both({ checks: "passing", merge: "unknown" })).toEqual(["ok", "Open, Checks passed"]);
		expect(both({ state: "merged", merge: "conflicting" })).toEqual(["merged", "Merged"]);
		const icon = (status: Partial<PullRequestStatus>) =>
			renderToStaticMarkup(<PullRequestBadges links={[link(1, status)]} limit={1} />).includes("git-merge-conflict");
		expect(icon({ merge: "conflicting" })).toBe(true);
		expect(icon({ state: "closed", merge: "conflicting" })).toBe(false);
	});

	test("a row shows the newest links and how many more there are, with the state in words", () => {
		const html = renderToStaticMarkup(
			<PullRequestBadges links={[link(1), link(2), link(3, { checks: "failing" })]} limit={2} />,
		);
		expect(html).toContain('aria-label="Pull request #3: Open, Checks failed"');
		expect(html).toContain("#2");
		expect(html).not.toContain("#1");
		expect(html).toContain("+1");
	});

	test("a badge says how large the diff is, also once merged", () => {
		const changes = { files: 2, added: 1234, removed: 1 };
		const html = renderToStaticMarkup(
			<PullRequestBadges links={[link(1, { state: "merged", changes })]} limit={1} />,
		);
		expect(html).toContain('aria-label="Pull request #1: Merged, 2 files changed, 1,234 additions, 1 deletion"');
	});

	test("a failed one is never cut off for newer ones, and merged or closed ones are cut off first", () => {
		const shown = (links: PullRequestLink[], limit: number): string[] =>
			[
				...renderToStaticMarkup(<PullRequestBadges links={links} limit={limit} />).matchAll(
					/aria-label="Pull request (#\d+)/g,
				),
			].map(m => m[1]!);
		const links = [
			link(1, { checks: "failing" }),
			link(2, { review: "changes_requested" }),
			link(3, { checks: "pending" }),
			link(4),
			link(5, { state: "merged", checks: "failing" }),
			link(6, { state: "closed" }),
		];
		expect(shown(links, 2)).toEqual(["#2", "#1"]);
		expect(shown(links, 6)).toEqual(["#2", "#1", "#4", "#3", "#6", "#5"]);
	});

	test("search finds a session by its pull request's number, address and title", () => {
		const sessions = [
			gatewaySession({ id: "a", pullRequests: [link(1649, { title: "Fix the flicker" })] }),
			gatewaySession({ id: "b" }),
		];
		for (const query of ["#1649", "https://github.com/acme/app/pull/1649", "flicker"])
			expect(searchSessions(sessions, query).map(s => s.id)).toEqual(["a"]);
	});

	test("the service worker shows a notification about failed checks", () => {
		const payload = {
			type: "notify",
			thread: "t",
			machine: "m",
			sessionId: "s",
			kind: "checks_failed",
			title: "box: Fix",
			body: "#1 checks failed: CI / test",
			url: "#/m/m/s/s",
		};
		expect(parsePushPayload(payload)).toMatchObject({ kind: "checks_failed" });
	});
});
