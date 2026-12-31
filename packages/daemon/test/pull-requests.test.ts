import { afterEach, describe, expect, test } from "bun:test";
import type { AttentionEvent, GatewaySessionInfo, PullRequestReport } from "@omp-web/protocol";
import type { AttentionSink } from "../src/attention";
import { createdPullRequests, opensPullRequest, PullRequestWatcher, type RunGh } from "../src/pull-requests";
import { Harness, makeRepo, SELF, type TestClient } from "./gateway-harness";

const URL_1 = "https://github.com/acme/app/pull/1";
const URL_2 = "https://github.com/acme/app/pull/2";
const text = (value: string) => ({ content: [{ type: "text", text: value }] });

describe("noticing a pull request the agent opens", () => {
	test("a creating call is a shell command, code that runs one, or the github tool; mentioning it is not", () => {
		for (const args of [
			{ command: "gh pr create --fill" },
			{ command: 'cd /w && gh pr create --title "x" --body-file b.md' },
			{ command: "git push\nurl=$(gh pr create --fill)" },
			{ command: "GH_HOST=ghe.acme.dev gh pr new" },
			{ code: 'await sh("gh pr create --fill")' },
			{ code: 'run(["gh", "pr", "create"])' },
			{ op: "pr_create", title: "x" },
		])
			expect(opensPullRequest(args), JSON.stringify(args)).toBe(true);
		for (const args of [
			{ command: "gh pr view 1" },
			{ command: 'rg "gh pr create" docs' },
			{ command: "# gh pr create" },
			{ op: "pr_checkout" },
			{ path: "notes.md", content: "gh pr create" },
			null,
		])
			expect(opensPullRequest(args), JSON.stringify(args)).toBe(false);
	});

	test("every address gh prints on its own line counts, else the only one mentioned; several are ambiguous", () => {
		const created = (value: string) => createdPullRequests(text(value));
		expect(created(`Creating pull request for a into main in acme/app\n\n${URL_1}\n`)).toEqual([URL_1]);
		expect(created(`a pull request already exists:\n${URL_1}\nsee ${URL_2}`)).toEqual([URL_1]);
		expect(created(`Creating a\n${URL_2}\r\nCreating b\n${URL_1}\n${URL_2}\n`)).toEqual([URL_2, URL_1]);
		expect(created(`URL: ${URL_1}`)).toEqual([URL_1]);
		expect(created(`PR: ${URL_1}/files`)).toEqual([URL_1]);
		expect(created(`either ${URL_1} or ${URL_2}`)).toEqual([]);
		expect(created("https://github.com/acme/app/issues/1")).toEqual([]);
		expect(createdPullRequests(undefined)).toEqual([]);
	});
});

interface Check {
	name: string;
	conclusion?: string;
	startedAt?: string;
	event?: string;
}

function node(checks: Check[] | null, overrides: Record<string, unknown> = {}) {
	return {
		pullRequest: {
			title: "Add it",
			state: "OPEN",
			isDraft: false,
			reviewDecision: null,
			mergeable: "MERGEABLE",
			mergeStateStatus: "CLEAN",
			headRefOid: "aaa",
			changedFiles: 2,
			additions: 30,
			deletions: 4,
			commits: {
				nodes: [
					{
						commit: {
							statusCheckRollup: checks && {
								state: "SUCCESS",
								contexts: {
									pageInfo: { hasNextPage: false },
									nodes: checks.map(c => ({
										__typename: "CheckRun",
										name: c.name,
										status: c.conclusion ? "COMPLETED" : "IN_PROGRESS",
										conclusion: c.conclusion ?? null,
										startedAt: c.startedAt ?? "2026-01-01T00:00:00Z",
										checkSuite: { workflowRun: { event: c.event ?? "push", workflow: { name: "CI" } } },
									})),
								},
							},
						},
					},
				],
			},
			...overrides,
		},
	};
}

const answer = (data: unknown, errors?: unknown) => ({
	code: errors ? 1 : 0,
	stdout: JSON.stringify({ data, errors }),
	stderr: "",
});

/** The reports of one read of `urls`. */
async function readOnce(run: RunGh, urls: string[]): Promise<PullRequestReport[]> {
	const reports: PullRequestReport[] = [];
	const done = Promise.withResolvers<void>();
	const watcher = new PullRequestWatcher(
		report => {
			reports.push(report);
			if (reports.length === urls.length) done.resolve();
		},
		{ run, intervalMs: 60_000 },
	);
	watcher.watch(urls);
	await done.promise;
	watcher.watch([]);
	return reports;
}

describe("reading pull requests", () => {
	const checksOf = async (checks: Check[] | null) => {
		const [report] = await readOnce(async () => answer({ p0: node(checks) }), [URL_1]);
		return report && "status" in report ? [report.status.checks, report.status.failed] : report;
	};

	test("one failure outweighs running checks, a running one outweighs passed ones, and cancelled is not failed", async () => {
		expect(await checksOf(null)).toEqual(["none", []]);
		expect(
			await checksOf([
				{ name: "a", conclusion: "SUCCESS" },
				{ name: "b", conclusion: "SKIPPED" },
			]),
		).toEqual(["passing", []]);
		expect(await checksOf([{ name: "a", conclusion: "SUCCESS" }, { name: "b" }])).toEqual(["pending", []]);
		expect(await checksOf([{ name: "a", conclusion: "FAILURE" }, { name: "b" }])).toEqual(["failing", ["CI / a"]]);
		expect(
			await checksOf([
				{ name: "a", conclusion: "CANCELLED" },
				{ name: "b", conclusion: "SUCCESS" },
			]),
		).toEqual(["cancelled", []]);
	});

	test("a check started again counts once, by its newest start; the same check of another event is another check", async () => {
		const failed = { name: "a", conclusion: "FAILURE", startedAt: "2026-01-01T00:00:00Z" };
		const passed = { name: "a", conclusion: "SUCCESS", startedAt: "2026-01-01T01:00:00Z" };
		expect(await checksOf([passed, failed])).toEqual(["passing", []]);
		expect(await checksOf([failed, { ...passed, event: "pull_request" }])).toEqual(["failing", ["CI / a"]]);
	});

	test("a check GitHub lists as null counts through GitHub's own summary", async () => {
		const withNull = async (state: string, checks: Check[]) => {
			const data = node(checks);
			const rollup = data.pullRequest.commits.nodes[0]!.commit.statusCheckRollup!;
			rollup.state = state;
			(rollup.contexts.nodes as unknown[]).push(null);
			const [report] = await readOnce(async () => answer({ p0: data }), [URL_1]);
			return report && "status" in report ? [report.status.checks, report.status.failed] : report;
		};
		const passed = { name: "a", conclusion: "SUCCESS" };
		expect(await withNull("SUCCESS", [passed])).toEqual(["passing", []]);
		expect(await withNull("SUCCESS", [])).toEqual(["passing", []]);
		expect(await withNull("PENDING", [passed])).toEqual(["pending", []]);
		expect(await withNull("FAILURE", [passed])).toEqual(["failing", []]);
		expect(await withNull("FAILURE", [{ name: "b", conclusion: "FAILURE" }])).toEqual(["failing", ["CI / b"]]);
	});

	test("conflicts, an outdated branch and unmet rules are told apart", async () => {
		const mergeOf = async (mergeable: string, mergeStateStatus: string) => {
			const [report] = await readOnce(
				async () => answer({ p0: node([], { mergeable, mergeStateStatus }) }),
				[URL_1],
			);
			return report && "status" in report ? report.status.merge : report;
		};
		expect(await mergeOf("CONFLICTING", "DIRTY")).toBe("conflicting");
		expect(await mergeOf("CONFLICTING", "UNKNOWN")).toBe("conflicting");
		expect(await mergeOf("MERGEABLE", "BEHIND")).toBe("behind");
		expect(await mergeOf("MERGEABLE", "BLOCKED")).toBe("blocked");
		expect(await mergeOf("MERGEABLE", "UNSTABLE")).toBe("clean");
		expect(await mergeOf("UNKNOWN", "UNKNOWN")).toBe("unknown");
	});

	test("an answer of an unexpected shape is an error of that pull request only", async () => {
		const reports = await readOnce(
			async () => answer({ p0: node([], { commits: null }), p1: node([]) }),
			[URL_1, URL_2],
		);
		expect(reports[0]).toMatchObject({ url: URL_1, error: expect.stringContaining("cannot read GitHub's answer") });
		expect(reports[1]).toMatchObject({ url: URL_2, status: { state: "open" } });
	});

	test("one unreadable pull request does not hide the others of its request", async () => {
		const calls: (readonly string[])[] = [];
		const reports = await readOnce(
			async args => {
				calls.push(args);
				return answer({ p0: null, p1: node([], { state: "MERGED", reviewDecision: "APPROVED" }) }, [
					{ message: "Could not resolve to a Repository", path: ["p0"] },
				]);
			},
			[URL_1, URL_2],
		);
		expect(calls).toHaveLength(1);
		expect(reports[0]).toEqual({ url: URL_1, error: "Could not resolve to a Repository" });
		expect(reports[1]).toMatchObject({ url: URL_2, status: { state: "merged", review: "approved" } });
	});

	test("gh missing or signed out is reported as such", async () => {
		const missing = await readOnce(async () => {
			throw new Error("ENOENT");
		}, [URL_1]);
		expect(missing).toEqual([{ url: URL_1, error: "GitHub CLI (gh) is not installed on this machine" }]);
		const signedOut = await readOnce(
			async () => ({ code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login\n" }),
			[URL_1],
		);
		expect(signedOut).toEqual([{ url: URL_1, error: "To get started with GitHub CLI, please run:  gh auth login" }]);
	});

	test("the enterprise token goes only to the configured host, not to any host a link names", async () => {
		const saved = { host: process.env.GH_HOST, token: process.env.GH_ENTERPRISE_TOKEN };
		process.env.GH_HOST = "ghe.acme.dev";
		process.env.GH_ENTERPRISE_TOKEN = "secret";
		try {
			const tokens: Record<string, string | undefined> = {};
			await readOnce(
				async (args, env) => {
					tokens[args[3]!] = env.GH_ENTERPRISE_TOKEN;
					return answer({ p0: node([]) });
				},
				["https://ghe.acme.dev/a/b/pull/1", "https://evil.example/a/b/pull/1"],
			);
			expect(tokens).toEqual({ "ghe.acme.dev": "secret", "evil.example": undefined });
		} finally {
			for (const [key, value] of [
				["GH_HOST", saved.host],
				["GH_ENTERPRISE_TOKEN", saved.token],
			] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});

describe("links across daemon, gateway and browser", () => {
	class Sink implements AttentionSink {
		events: AttentionEvent[] = [];
		attention(_machine: string, event: AttentionEvent): void {
			this.events.push(event);
		}
		seen(): void {}
	}

	let h: Harness | undefined;
	afterEach(async () => {
		await h?.stop();
		h = undefined;
	});

	/** What `gh` answers for every pull request, and which ones it was asked for. */
	class FakeGh {
		answer: unknown = node([{ name: "test" }]);
		reads = 0;
		run: RunGh = async () => {
			this.reads++;
			return answer({ p0: this.answer });
		};
	}

	async function start(): Promise<{ gh: FakeGh; sink: Sink; client: TestClient; id: string }> {
		const gh = new FakeGh();
		const sink = new Sink();
		h = await Harness.start({
			repo: await makeRepo(),
			attention: sink,
			pullRequests: { run: gh.run, intervalMs: 10 },
		});
		const client = await h.connect();
		return { gh, sink, client, id: await h.createSession(client) };
	}

	const listed = (client: TestClient): GatewaySessionInfo => {
		const frame = client.frames.findLast(f => f.t === "sessions" && f.m === SELF);
		if (frame?.t !== "sessions") throw new Error("no session list yet");
		return frame.sessions[0]!;
	};
	const checks = (client: TestClient) => listed(client).pullRequests?.[0]?.status?.checks;

	test("a pull request the agent opens is linked and read; failing checks notify once per commit; a merged one is left alone", async () => {
		const { gh, sink, client } = await start();
		const source = h!.sources[0]!;
		source.emit({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "gh pr create --fill" },
		} as never);
		source.emit({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			result: text(`${URL_1}\n`),
		} as never);
		await client.until(() => checks(client) === "pending");
		expect(listed(client).pullRequests![0]).toMatchObject({ url: URL_1, status: { title: "Add it", state: "open" } });

		gh.answer = node([{ name: "test", conclusion: "FAILURE" }]);
		await client.until(() => checks(client) === "failing");
		const reads = gh.reads;
		await client.until(() => gh.reads > reads + 2);
		expect(sink.events).toHaveLength(1);
		expect(sink.events[0]).toMatchObject({
			kind: "checks_failed",
			detail: "#1 checks failed: CI / test",
			pullRequest: URL_1,
		});

		gh.answer = node([{ name: "test", conclusion: "FAILURE" }], { headRefOid: "bbb" });
		await client.until(() => sink.events.length === 2);

		gh.answer = node([], { state: "MERGED" });
		await client.until(() => listed(client).pullRequests?.[0]?.status?.state === "merged");
		expect(h!.local.peer.pullRequestWatch).toBe('{"t":"pr.watch","urls":[]}');
	});

	test("one command that opens several pull requests links them all", async () => {
		const { client } = await start();
		const source = h!.sources[0]!;
		source.emit({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: 'for b in a b; do gh pr create --fill --head "$b"; done' },
		} as never);
		source.emit({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			result: text(`${URL_1}\n${URL_2}\n`),
		} as never);
		await client.until(() => listed(client).pullRequests?.length === 2);
		expect(listed(client).pullRequests!.map(l => l.url)).toEqual([URL_1, URL_2]);
	});

	test("linking by address: a sub-page names the same one, one already failing is no news, other addresses are refused", async () => {
		const { gh, sink, client, id } = await start();
		gh.answer = node([{ name: "test", conclusion: "FAILURE" }]);
		const link = (t: "pr.link" | "pr.unlink", url: string) => client.call({ t, sessionId: id, url } as never);
		expect(await link("pr.link", "https://github.com/acme/app/issues/1")).toMatchObject({ ok: false });
		expect(await client.call({ t: "pr.link", sessionId: "nope", url: URL_1 } as never)).toMatchObject({ ok: false });
		expect(await link("pr.link", `${URL_1}/files#diff`)).toMatchObject({ ok: true });
		await client.until(() => checks(client) === "failing");
		expect(await link("pr.link", URL_1)).toMatchObject({ ok: true });
		expect(listed(client).pullRequests).toHaveLength(1);
		expect(sink.events).toEqual([]);

		expect(await link("pr.unlink", URL_1)).toMatchObject({ ok: true });
		await client.until(() => listed(client).pullRequests === undefined);
	});

	test("a conflict stands while GitHub works the merge state out again, until the head changes", async () => {
		const { gh, client, id } = await start();
		const status = () => listed(client).pullRequests?.[0]?.status;
		const unknown = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
		gh.answer = node([], { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
		await client.call({ t: "pr.link", sessionId: id, url: URL_1 } as never);
		await client.until(() => status()?.merge === "conflicting");
		gh.answer = node([], { ...unknown, title: "Renamed" });
		await client.until(() => status()?.title === "Renamed");
		expect(status()?.merge).toBe("conflicting");
		gh.answer = node([], { ...unknown, headRefOid: "bbb" });
		await client.until(() => status()?.head === "bbb");
		expect(status()?.merge).toBe("unknown");
	});

	test("a merged one stored without the size of its diff is read once more, and its checks are no news", async () => {
		const { gh, sink, client, id } = await start();
		const status = () => listed(client).pullRequests?.[0]?.status;
		gh.answer = node([], { state: "MERGED" });
		await client.call({ t: "pr.link", sessionId: id, url: URL_1 } as never);
		await client.until(() => status()?.state === "merged");
		expect(status()?.changes).toEqual({ files: 2, added: 30, removed: 4 });

		const { changes: _, ...old } = status()!;
		h!.store.savePullRequest(listed(client).threadId, { url: URL_1, status: old });
		gh.answer = node([{ name: "test", conclusion: "FAILURE" }], { state: "MERGED", additions: 31 });
		await client.call({ t: "pr.link", sessionId: id, url: URL_2 } as never);
		await client.until(() => status()?.changes?.added === 31);
		await client.until(() => h!.local.peer.pullRequestWatch === '{"t":"pr.watch","urls":[]}');
		expect(sink.events).toEqual([]);
	});

	test("a failed read keeps the last state and says why; the next good one clears it", async () => {
		const { gh, sink, client, id } = await start();
		await client.call({ t: "pr.link", sessionId: id, url: URL_1 } as never);
		await client.until(() => checks(client) === "pending");
		gh.answer = null;
		await client.until(() => listed(client).pullRequests?.[0]?.error !== undefined);
		expect(checks(client)).toBe("pending");
		gh.answer = node([{ name: "test", conclusion: "SUCCESS" }]);
		await client.until(() => checks(client) === "passing");
		expect(listed(client).pullRequests![0]!.error).toBeUndefined();
		expect(sink.events).toEqual([]);
	});
});
