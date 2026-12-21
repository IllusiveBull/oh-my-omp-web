import "./dom-shim";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Ack, UsageReportWire } from "@omp-web/protocol";
import { AccountsPanel } from "../src/components/accounts-panel";
import { UsageMenu } from "../src/components/usage-menu";
import { ompUsageEntries, usageOf } from "../src/lib/usage";
import { type AuthViewState, type ClientRequest, DaemonClient, EMPTY_AUTH } from "../src/store/daemon-client";
import { type FakeDom, installFakeDom } from "./fake-dom";
import { brokerStatus, machineSummary } from "./fixtures";

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());

const noop = (): void => {};

const claudeReport = (usedFraction: number, fetchedAt = 1_760_000_000_000): UsageReportWire => ({
	provider: "anthropic",
	fetchedAt,
	identity: "me@example.com",
	planType: "Max",
	limits: [
		{
			id: "claude:5h",
			label: "5-hour",
			windowId: "5h",
			usedFraction,
			status: usedFraction >= 0.8 ? "warning" : "ok",
			unit: "percent",
		},
	],
});

const codexReport = (usedFraction: number, fetchedAt = 1_760_000_000_000): UsageReportWire => ({
	provider: "openai-codex",
	fetchedAt,
	identity: "me@example.com",
	limits: [
		{
			id: "codex:primary",
			label: "5-hour",
			windowId: "5h",
			usedFraction,
			status: "ok",
			unit: "percent",
		},
	],
});

const disabledAuth = (): AuthViewState => ({
	...EMPTY_AUTH,
	broker: brokerStatus({ phase: "disabled", url: null, pid: null }),
});

describe("machine-local omp usage", () => {
	test("ompUsageEntries collapses identical provider accounts across machines to the newest report", () => {
		const machines = [machineSummary({ id: "m1", name: "Win" }), machineSummary({ id: "m2", name: "Mac" })];
		const entries = ompUsageEntries(
			{
				m1: { checkedAt: 100, generatedAt: 100, reports: [claudeReport(0.2, 100)], error: null },
				m2: { checkedAt: 200, generatedAt: 200, reports: [claudeReport(0.55, 200)], error: null },
			},
			machines,
		);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.report?.limits[0]?.usedFraction).toBe(0.55);
		expect(entries[0]?.machines).toEqual(["Win", "Mac"]);
		expect(entries[0]?.origin).toBeNull();
	});

	test("UsageMenu probes omp.usage when the gateway broker is disabled and renders Claude and Codex quotas", async () => {
		const asked: string[] = [];
		const client = new DaemonClient("ws://x/ws");
		client.request = (async (machine: string, request: ClientRequest): Promise<Ack> => {
			if (request.t === "omp.usage") {
				asked.push(machine);
				return {
					t: "ack",
					reqId: "1",
					ok: true,
					data: { generatedAt: 1_760_000_000_000, reports: [claudeReport(0.35), codexReport(0.15)] },
				};
			}
			return { t: "ack", reqId: "1", ok: true };
		}) as DaemonClient["request"];
		const machine = machineSummary({ id: "win", name: "Windows", online: true });
		const mounted = await dom.mount(
			<UsageMenu
				client={client}
				auth={disabledAuth()}
				machines={[machine]}
				provider="anthropic"
				pin={null}
				onSeeAll={noop}
			/>,
		);
		try {
			await mounted.until(() => mounted.query(".usage-pill") !== null);
			expect(asked).toEqual(["win"]);
			expect(mounted.container.textContent).toContain("Claude");
			expect(mounted.container.textContent).toContain("35%");
		} finally {
			await mounted.unmount();
		}
	});

	test("AccountsPanel renders machine-local Claude and Codex quotas when the gateway broker is disabled", async () => {
		const client = new DaemonClient("ws://x/ws");
		client.setAccountsOpen = noop;
		client.request = (async (_machine: string, request: ClientRequest): Promise<Ack> => {
			if (request.t === "omp.usage") {
				return {
					t: "ack",
					reqId: "1",
					ok: true,
					data: { generatedAt: 1_760_000_000_000, reports: [claudeReport(0.42), codexReport(0.1)] },
				};
			}
			return { t: "ack", reqId: "1", ok: true };
		}) as DaemonClient["request"];
		const machine = machineSummary({ id: "win", name: "Windows", online: true });
		const mounted = await dom.mount(
			<AccountsPanel client={client} auth={disabledAuth()} machines={[machine]} onClose={noop} />,
		);
		try {
			await mounted.until(() => mounted.query('[data-section="accounts"]') !== null);
			const text = mounted.container.textContent ?? "";
			expect(text).toContain("Claude");
			expect(text).toContain("Codex");
			expect(text).toContain("42%");
			expect(text).toContain("on Windows");
		} finally {
			await mounted.unmount();
		}
	});

	test("UsageStore does not probe omp.usage on gateway-broker machines while the gateway broker is running", () => {
		const asked: string[] = [];
		const client = new DaemonClient("ws://x/ws");
		client.authRequest = (async () => ({ t: "ack", reqId: "1", ok: true })) as DaemonClient["authRequest"];
		client.request = (async (machine: string, request: ClientRequest): Promise<Ack> => {
			if (request.t === "omp.usage") asked.push(machine);
			return { t: "ack", reqId: "1", ok: true };
		}) as DaemonClient["request"];
		const store = usageOf(client);
		const machines = [
			machineSummary({
				id: "m1",
				online: true,
				broker: { source: "gateway", state: "ok", checkedAt: 1, lastOkAt: 1 },
			}),
			machineSummary({
				id: "m2",
				online: true,
				broker: { source: "local", state: "ok", checkedAt: 1, lastOkAt: 1 },
			}),
		];
		store.ensure({ ...EMPTY_AUTH, broker: brokerStatus({ phase: "running" }) }, machines, 60_000, 10_000);
		expect(asked).toEqual(["m2"]);
	});
});
