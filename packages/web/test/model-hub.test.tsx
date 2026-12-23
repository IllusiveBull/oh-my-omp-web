import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Ack, ModelRolesWire, SessionOptions } from "@omp-web/protocol";
import {
	applyFallbackEdit,
	effectiveRoles,
	isWildcardSelector,
	ModelHub,
	moveFallback,
	parseRoleSelector,
	removeFallback,
} from "../src/components/model-hub";
import { type ClientRequest, DaemonClient } from "../src/store/daemon-client";
import { type FakeDom, installFakeDom } from "./fake-dom";

const ROLES: ModelRolesWire = {
	roles: [
		{ id: "default", name: "Default", selector: "a/big:medium" },
		{ id: "smol", name: "Fast", selector: "a/small" },
		{ id: "slow", name: "Thinking" },
	],
	cycle: ["smol", "default"],
	fallbackChains: {
		default: ["b/other:high", "a/small"],
		"a/*": ["b/*"],
	},
};
const LADDER = (...values: string[]) => values.map(value => ({ value, label: value, description: `${value}…` }));
const OPTIONS: SessionOptions = {
	models: [
		{ provider: "a", id: "big", thinking: LADDER("inherit", "off", "auto", "low", "medium", "high") },
		{ provider: "a", id: "small", thinking: [] }, // does not reason
		{ provider: "b", id: "other", thinking: LADDER("inherit", "off", "low", "high") },
	],
	thinkingLevels: ["off", "low", "high"],
};

class RolesClient extends DaemonClient {
	requests: ClientRequest[] = [];
	rolesState: ModelRolesWire;
	constructor(url: string, initial: ModelRolesWire = ROLES) {
		super(url);
		this.rolesState = structuredClone(initial);
	}
	override request(_machine: string, request: ClientRequest): Promise<Ack> {
		this.requests.push(request);
		if (request.t === "session.set_fallback_chain") {
			const chains = { ...this.rolesState.fallbackChains };
			if (request.chain.length === 0) delete chains[request.key];
			else chains[request.key] = [...request.chain];
			this.rolesState = { ...this.rolesState, fallbackChains: chains };
			return Promise.resolve({ t: "ack", reqId: "", ok: true });
		}
		const data =
			request.t === "session.roles" ? this.rolesState : request.t === "session.options" ? OPTIONS : undefined;
		return Promise.resolve({ t: "ack", reqId: "", ok: true, data });
	}
}

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());

function hub(client: DaemonClient, ran: string[], closed: { n: number }) {
	return (
		<ModelHub
			client={client}
			machine="m"
			sessionId="s"
			model="a/big"
			thinkingLevel="medium"
			onRun={command => {
				ran.push(command);
				return Promise.resolve({ ok: true });
			}}
			onClose={() => closed.n++}
		/>
	);
}

describe("parseRoleSelector", () => {
	test("splits a thinking suffix only when the model offers it", () => {
		const [big, small] = OPTIONS.models;
		expect(parseRoleSelector("a/big:medium", OPTIONS.models)).toEqual({ model: big, thinking: "medium" });
		expect(parseRoleSelector("a/big", OPTIONS.models)).toEqual({ model: big, thinking: "inherit" });
		expect(parseRoleSelector("a/small", OPTIONS.models)).toEqual({ model: small, thinking: "inherit" });
		expect(parseRoleSelector("a/small:high", OPTIONS.models)).toBeNull();
		expect(parseRoleSelector("z/unknown", OPTIONS.models)).toBeNull();
	});
});

const ON_PRESET: ModelRolesWire = {
	...ROLES,
	presets: { fast: { default: "b/other:high", slow: null, scout: "a/small" }, deep: {} },
	preset: { name: "fast", edits: { smol: "a/big" }, edited: true },
};

describe("effectiveRoles", () => {
	test("on a preset: session edits, then the preset (null unsets), then the configured roles", () => {
		expect(effectiveRoles(ON_PRESET).map(r => [r.id, r.selector])).toEqual([
			["default", "b/other:high"],
			["smol", "a/big"],
			["slow", undefined],
			["scout", "a/small"],
		]);
	});

	test("a deleted preset without edits leaves the configured roles", () => {
		const gone: ModelRolesWire = { ...ROLES, presets: {}, preset: { name: "fast", edited: false } };
		expect(effectiveRoles(gone)).toBe(gone.roles);
	});
});

describe("fallback chain helpers", () => {
	test("applyFallbackEdit replaces and deduplicates or appends", () => {
		expect(applyFallbackEdit(["a/1", "b/2"], 0, "b/2")).toEqual(["b/2"]);
		expect(applyFallbackEdit(["a/1", "b/2"], 1, "c/3:low")).toEqual(["a/1", "c/3:low"]);
		expect(applyFallbackEdit(["a/1"], null, "b/2")).toEqual(["a/1", "b/2"]);
		expect(applyFallbackEdit(["a/1"], null, "a/1")).toEqual(["a/1"]);
	});

	test("moveFallback swaps adjacent slots and ignores out-of-bounds moves", () => {
		expect(moveFallback(["a/1", "b/2", "c/3"], 1, -1)).toEqual(["b/2", "a/1", "c/3"]);
		expect(moveFallback(["a/1", "b/2", "c/3"], 1, 1)).toEqual(["a/1", "c/3", "b/2"]);
		expect(moveFallback(["a/1", "b/2"], 0, -1)).toEqual(["a/1", "b/2"]);
		expect(moveFallback(["a/1", "b/2"], 1, 1)).toEqual(["a/1", "b/2"]);
	});

	test("removeFallback removes the chosen slot", () => {
		expect(removeFallback(["a/1", "b/2"], 0)).toEqual(["b/2"]);
		expect(removeFallback(["a/1"], 0)).toEqual([]);
	});

	test("isWildcardSelector recognises provider and prefixed wildcards", () => {
		expect(isWildcardSelector("google/*")).toBe(true);
		expect(isWildcardSelector("openrouter/google/*")).toBe(true);
		expect(isWildcardSelector("/*")).toBe(false);
		expect(isWildcardSelector("google/gemini")).toBe(false);
		expect(isWildcardSelector("google /*")).toBe(false);
	});
});

describe("ModelHub", () => {
	test("lists the roles and their fallback chains; no per-role switch", async () => {
		const client = new RolesClient("ws://x/ws");
		const view = await dom.mount(hub(client, [], { n: 0 }));
		await view.until(() => view.queryAll("[data-role]").length === 3);
		expect(view.queryAll(".model-role-selector").map(e => e.textContent)).toEqual([
			"a/big:medium",
			"a/small",
			"unset",
		]);
		expect(view.queryAll("[data-role=smol] .model-role-actions button").map(b => b.textContent?.trim())).toEqual([
			"Change",
			"Fallback",
		]);
		expect(view.queryAll('[data-fallback-key="default"] .model-fallback-selector').map(e => e.textContent)).toEqual([
			"b/other:high",
			"a/small",
		]);
		expect(view.queryAll('[data-chain-key="a/*"] .model-fallback-selector').map(e => e.textContent)).toEqual(["b/*"]);
		await view.unmount();
	});

	test("Change starts on the role's model and thinking; the strip is the model's own, inherit saves no suffix", async () => {
		const client = new RolesClient("ws://x/ws");
		const ran: string[] = [];
		const view = await dom.mount(hub(client, ran, { n: 0 }));
		await view.until(() => view.queryAll("[data-role]").length === 3);

		await view.click("[data-role=default] .model-role-actions button");
		const strip = () => view.queryAll("[data-role=default] [role=radio]").map(b => b.textContent);
		const on = () => view.query("[data-role=default] [role=radio][aria-checked=true]")?.textContent;
		expect(strip()).toEqual(["inherit", "off", "auto", "low", "medium", "high"]);
		expect(on()).toBe("medium");
		// Another model: its own ladder (no auto); medium is not on it, so back to inherit.
		await view.type("input[name=role-model-filter]", "oth");
		await view.click("[data-role=default] .chip-option");
		expect(strip()).toEqual(["inherit", "off", "low", "high"]);
		expect(on()).toBe("inherit");
		await view.click("[data-role=default] .btn--primary");
		await view.until(() => ran.length > 0);
		expect(client.requests.filter(r => r.t === "session.set_role")).toEqual([
			{ t: "session.set_role", sessionId: "s", role: "default", selector: "b/other" },
		]);
		expect(ran).toEqual(["/switch b/other"]); // the default role also switches the session

		// A model that does not reason has no strip.
		await view.click("[data-role=slow] .model-role-actions button");
		await view.type("input[name=role-model-filter]", "small");
		await view.click("[data-role=slow] .chip-option");
		expect(view.queryAll("[data-role=slow] [role=radio]")).toEqual([]);
		await view.click("[data-role=slow] .btn--primary");
		await view.until(() => client.requests.filter(r => r.t === "session.set_role").length === 2);
		expect(client.requests.filter(r => r.t === "session.set_role").at(-1)).toEqual({
			t: "session.set_role",
			sessionId: "s",
			role: "slow",
			selector: "a/small",
		});
		expect(ran).toEqual(["/switch b/other"]); // not the session's role
		await view.unmount();
	});

	test("edits, reorders, adds, and removes fallback models for roles and model/provider chains", async () => {
		const client = new RolesClient("ws://x/ws");
		const ran: string[] = [];
		const view = await dom.mount(hub(client, ran, { n: 0 }));
		await view.until(() => view.queryAll("[data-role]").length === 3);

		// Edit existing fallback 1 on default (`b/other:high` -> change thinking to `low`).
		await view.click('[data-fallback-key="default"][data-fallback-index="0"] .btn');
		expect(view.query('[data-testid="fallback-editor"] [role=radio][aria-checked=true]')?.textContent).toBe("high");
		const lowRadio = view.queryAll('[data-testid="fallback-editor"] [role=radio]').find(b => b.textContent === "low");
		expect(lowRadio).toBeDefined();
		await view.act(() => lowRadio!.click());
		await view.click('[data-testid="fallback-editor"] .btn--primary');
		await view.until(() => client.requests.filter(r => r.t === "session.set_fallback_chain").length === 1);
		expect(client.requests.filter(r => r.t === "session.set_fallback_chain").at(-1)).toEqual({
			t: "session.set_fallback_chain",
			sessionId: "s",
			key: "default",
			chain: ["b/other:low", "a/small"],
		});
		expect(ran).toEqual([]); // fallback edits do not switch the live session

		// Move fallback 2 up ahead of fallback 1.
		await view.click(
			'[data-fallback-key="default"][data-fallback-index="1"] button[aria-label="Move fallback 2 up"]',
		);
		await view.until(() => client.requests.filter(r => r.t === "session.set_fallback_chain").length === 2);
		expect(client.requests.filter(r => r.t === "session.set_fallback_chain").at(-1)).toEqual({
			t: "session.set_fallback_chain",
			sessionId: "s",
			key: "default",
			chain: ["a/small", "b/other:low"],
		});

		// Add a fallback to `smol`.
		await view.click('[data-role=smol] button[title="Add retry fallback model for Fast"]');
		await view.type('input[name="fallback-model-filter"]', "big");
		await view.click('[data-testid="fallback-editor"] .chip-option');
		await view.click('[data-testid="fallback-editor"] .btn--primary');
		await view.until(() => client.requests.filter(r => r.t === "session.set_fallback_chain").length === 3);
		expect(client.requests.filter(r => r.t === "session.set_fallback_chain").at(-1)).toEqual({
			t: "session.set_fallback_chain",
			sessionId: "s",
			key: "smol",
			chain: ["a/big"],
		});

		// Remove the single fallback on `a/*` clears that chain key.
		await view.click('[data-fallback-key="a/*"] button[aria-label="Remove fallback b/*"]');
		await view.until(() => client.requests.filter(r => r.t === "session.set_fallback_chain").length === 4);
		expect(client.requests.filter(r => r.t === "session.set_fallback_chain").at(-1)).toEqual({
			t: "session.set_fallback_chain",
			sessionId: "s",
			key: "a/*",
			chain: [],
		});

		// Create a new model fallback chain via `+ New chain` and pick a wildcard fallback.
		await view.click(".model-section-head button");
		await view.type('input[name="chain-key-filter"]', "other");
		await view.click('[data-testid="new-chain-editor"] .chip-option');
		const forProviderBtn = view
			.queryAll('[data-testid="new-chain-editor"] .model-role-save button')
			.find(b => b.textContent === "For b/*");
		expect(forProviderBtn).toBeDefined();
		await view.act(() => forProviderBtn!.click());
		await view.type('input[name="fallback-model-filter"]', "a/*");
		await view.click('[data-testid="fallback-editor"] .chip-option');
		await view.click('[data-testid="fallback-editor"] .btn--primary');
		await view.until(() => client.requests.filter(r => r.t === "session.set_fallback_chain").length === 5);
		expect(client.requests.filter(r => r.t === "session.set_fallback_chain").at(-1)).toEqual({
			t: "session.set_fallback_chain",
			sessionId: "s",
			key: "b/*",
			chain: ["a/*"],
		});
		await view.unmount();
	});

	test("the preset menu switches, clears and saves presets; role edits go to the preset the session is on", async () => {
		const client = new RolesClient("ws://x/ws", ON_PRESET);
		const ran: string[] = [];
		const view = await dom.mount(hub(client, ran, { n: 0 }));
		await view.until(() => view.queryAll("[data-role]").length === 4);
		expect(view.query("h2")?.textContent).toBe("Model roles · fast");
		await view.click(".model-preset-pick .btn");
		const presetOptions = () => view.queryAll(".model-preset-pick .chip-option");
		expect(presetOptions().map(o => o.textContent)).toEqual(["No preset (global roles)", "deep", "fast"]);
		expect(presetOptions().map(o => o.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
		// Picking the preset the session is on only closes the menu.
		await view.act(() => presetOptions()[2]!.click());
		expect(presetOptions()).toEqual([]);
		expect(ran).toEqual([]);
		expect(view.query("[data-testid=model-preset]")?.textContent).toContain("unsaved edits");

		const choose = async (label: string) => {
			await view.click(".model-preset-pick .btn");
			await view.act(() =>
				presetOptions()
					.find(o => o.textContent === label)!
					.click(),
			);
		};
		await choose("deep");
		await view.until(() => ran.length === 1);
		expect(ran).toEqual(["/modelpreset switch deep"]);
		await choose("No preset (global roles)");
		await view.until(() => ran.length === 2);
		expect(ran.at(-1)).toBe("/modelpreset clear");

		const saveTo = view.queryAll("[data-testid=model-preset] button").find(b => b.textContent === "Save to fast");
		await view.act(() => saveTo!.click());
		await view.until(() => ran.length === 3);
		expect(ran.at(-1)).toBe("/modelpreset save fast");

		// Save as: a new name creates, an existing one overwrites, an invalid one cannot be saved.
		const saveAs = view
			.queryAll("[data-testid=model-preset] button")
			.find(b => b.textContent?.includes("Save as preset"));
		await view.act(() => saveAs!.click());
		const submit = () => view.query("[data-testid=model-preset] .model-role-save .btn--primary")!;
		await view.type("input[name=model-preset-name]", "9bad");
		expect(submit().getAttribute("disabled")).not.toBeNull();
		await view.type("input[name=model-preset-name]", "deep");
		expect(submit().textContent).toBe("Overwrite deep");
		await view.type("input[name=model-preset-name]", "night-1");
		expect(submit().textContent).toBe("Create");
		await view.act(() => submit().click());
		await view.until(() => ran.length === 4);
		expect(ran.at(-1)).toBe("/modelpreset save night-1");

		// A role edit on a preset names it.
		await view.click("[data-role=slow] .model-role-actions button");
		await view.type("input[name=role-model-filter]", "small");
		await view.click("[data-role=slow] .chip-option");
		await view.click("[data-role=slow] .btn--primary");
		await view.until(() => client.requests.some(r => r.t === "session.set_role"));
		expect(client.requests.filter(r => r.t === "session.set_role")).toEqual([
			{ t: "session.set_role", sessionId: "s", role: "slow", selector: "a/small", preset: "fast" },
		]);
		await view.unmount();
	});

	test("a filter matching hundreds of models still lists, and can pick, the last of them", async () => {
		const many: SessionOptions = {
			thinkingLevels: [],
			models: Array.from({ length: 300 }, (_, i) => ({ provider: "z", id: `m${i}`, thinking: [] })),
		};
		class ManyClient extends RolesClient {
			override request(machine: string, request: ClientRequest): Promise<Ack> {
				if (request.t === "session.options") {
					return Promise.resolve({ t: "ack", reqId: "", ok: true, data: many });
				}
				return super.request(machine, request);
			}
		}
		const client = new ManyClient("ws://x/ws");
		const view = await dom.mount(hub(client, [], { n: 0 }));
		await view.until(() => view.queryAll("[data-role]").length === 3);
		await view.click("[data-role=slow] .model-role-actions button");
		await view.type("input[name=role-model-filter]", "z/m");
		expect(view.queryAll("[data-role=slow] .chip-option")).toHaveLength(300);
		await view.type("input[name=role-model-filter]", "z/m299");
		expect(view.query("[data-role=slow] .chip-option")?.textContent).toBe("z/m299");
		await view.unmount();
	});
});
