import "./dom-shim";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Toaster } from "../src/components/toaster";
import { toasts } from "../src/lib/toasts";
import { type FakeDom, installFakeDom } from "./fake-dom";

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());
beforeEach(() => {
	for (const t of toasts.getSnapshot()) toasts.dismiss(t.id);
});

const messages = (): string[] => toasts.getSnapshot().map(t => t.message);

describe("error toasts", () => {
	test("the close button removes only its own toast", async () => {
		const view = await dom.mount(<Toaster />);
		await view.act(() => toasts.error("first"));
		await view.act(() => toasts.error("second"));
		await view.click(".toast button");
		expect(messages()).toEqual(["second"]);
		expect(view.query(".toast-text")?.textContent).toBe("second");
		await view.unmount();
	});

	test("a toast leaves by itself", async () => {
		const view = await dom.mount(<Toaster durationMs={5} />);
		await view.act(() => toasts.error("gone soon"));
		expect(view.query(".toast")).not.toBeNull();
		await view.act(() => Bun.sleep(30));
		expect(view.query(".toast")).toBeNull();
		expect(messages()).toEqual([]);
		await view.unmount();
	});

	test("a repeated message is shown once, and a burst keeps the newest four", () => {
		for (const m of ["a", "b", "a"]) toasts.error(m);
		expect(messages()).toEqual(["b", "a"]);
		for (const m of ["c", "d", "e"]) toasts.error(m);
		expect(messages()).toEqual(["a", "c", "d", "e"]);
	});
});
