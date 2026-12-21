import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { OmpUsageProbe } from "../src/omp-usage";

const claudeReport: UsageReport = {
	provider: "anthropic",
	fetchedAt: 1_760_000_000_000,
	metadata: { email: "dev@example.com", planType: "Max" },
	limits: [
		{
			id: "claude:5h",
			label: "5-hour",
			scope: { provider: "anthropic", windowId: "5h" },
			window: { id: "5h", label: "5-hour", durationMs: 5 * 3_600_000, resetsAt: 1_760_010_000_000 },
			amount: { unit: "percent", usedFraction: 0.42 },
			status: "ok",
		},
	],
};

describe("OmpUsageProbe", () => {
	test("queries the configured broker's /v1/usage with its bearer token", async () => {
		const seen: { url: string; auth: string | null }[] = [];
		const probe = new OmpUsageProbe({
			broker: () => ({ source: "local", url: "http://127.0.0.1:8765", token: "tok-secret" }),
			fetch: async (url, init) => {
				seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
				return Response.json({ generatedAt: 1234, reports: [claudeReport] });
			},
		});
		const ack = await probe.probe();
		expect(seen).toEqual([{ url: "http://127.0.0.1:8765/v1/usage", auth: "Bearer tok-secret" }]);
		expect(ack.generatedAt).toBe(1234);
		expect(ack.reports).toHaveLength(1);
		expect(ack.reports[0]).toMatchObject({
			provider: "anthropic",
			identity: "dev@example.com",
			planType: "Max",
		});
		expect(ack.reports[0]!.limits[0]?.usedFraction).toBe(0.42);
	});

	test("reads local reports when no broker is configured and shares concurrent probes", async () => {
		let calls = 0;
		const probe = new OmpUsageProbe({
			now: () => 5_000,
			readLocalReports: async () => {
				calls++;
				await Bun.sleep(20);
				return [claudeReport];
			},
		});
		const [a, b] = await Promise.all([probe.probe(), probe.probe()]);
		expect(calls).toBe(1);
		expect(a.generatedAt).toBe(5_000);
		expect(b.reports).toEqual(a.reports);
		expect(a.reports[0]?.pinHashes?.length).toBeGreaterThan(0);
	});

	test("returns empty reports without creating agent.db when no local database exists", async () => {
		const missing = join(tmpdir(), `ompweb-missing-${crypto.randomUUID()}`, "agent.db");
		const probe = new OmpUsageProbe({ dbPath: missing, now: () => 9_000 });
		expect(await probe.probe()).toEqual({ generatedAt: 9_000, reports: [] });
		expect(existsSync(missing)).toBe(false);
	});
});
