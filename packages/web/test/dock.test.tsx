import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Dock, DockToolbar } from "../src/components/dock";
import { type FakeDom, installFakeDom, makeEvent } from "./fake-dom";

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());

describe("DockToolbar", () => {
	test("the Agents badge counts running sub-agents only; the tooltip still names all of them", async () => {
		const view = await dom.mount(<DockToolbar open={null} onToggle={() => {}} agents={{ total: 16, running: 2 }} />);
		expect(view.query("[data-tab=agents] .icon-btn-badge")?.textContent).toBe("2");
		expect(view.query("[data-tab=agents]")?.getAttribute("aria-label")).toBe("Agents: 16 sub-agents, 2 running");
		await view.unmount();

		const idle = await dom.mount(<DockToolbar open={null} onToggle={() => {}} agents={{ total: 16, running: 0 }} />);
		expect(idle.query("[data-tab=agents] .icon-btn-badge")).toBeNull();
		await idle.unmount();
	});

	test("Changes is the last tab and spells out the worktree's changes only while there are some", async () => {
		const changed = await dom.mount(
			<DockToolbar open={null} onToggle={() => {}} changes={{ files: 12, added: 985, removed: 296 }} />,
		);
		expect(changed.queryAll(".dock-tab").at(-1)?.getAttribute("data-tab")).toBe("changes");
		expect(changed.query("[data-tab=changes] .diffstat")?.textContent).toBe("+985−296");
		expect(changed.query("[data-tab=changes] .diffstat-blocks")).toBeNull(); // numbers only, no squares
		expect(changed.query("[data-tab=changes]")?.getAttribute("aria-label")).toBe(
			"Changes: 12 files changed, 985 additions, 296 deletions",
		);
		await changed.unmount();

		const clean = await dom.mount(
			<DockToolbar open={null} onToggle={() => {}} changes={{ files: 0, added: 0, removed: 0 }} />,
		);
		expect(clean.query("[data-tab=changes] .diffstat")).toBeNull();
		await clean.unmount();
	});

	test("artifacts dock tab highlights the Files toolbar button and titles the dock Artifacts", async () => {
		const toolbar = await dom.mount(<DockToolbar open="artifacts" onToggle={() => {}} />);
		expect(toolbar.query("[data-tab=files]")?.getAttribute("aria-pressed")).toBe("true");
		expect(toolbar.query("[data-tab=files] .dock-dot")).toBeNull();
		await toolbar.unmount();

		const withDot = await dom.mount(<DockToolbar open={null} onToggle={() => {}} artifactDot />);
		expect(withDot.query("[data-tab=files] .dock-dot")).not.toBeNull();
		expect(withDot.query("[data-tab=files]")?.getAttribute("aria-label")).toContain("new artifact");
		await withDot.unmount();

		const origWidth = window.innerWidth;
		Object.assign(window, { innerWidth: 1400 });
		try {
			const dock = await dom.mount(<Dock tab="artifacts" onClose={() => {}} />);
			expect(dock.query(".dock-title")?.textContent).toBe("Artifacts");
			await dock.unmount();
		} finally {
			Object.assign(window, { innerWidth: origWidth });
		}
	});
});

describe("Dock", () => {
	test("re-clamps width on window resize and cleans up drag listeners on lostpointercapture", async () => {
		const origWidth = window.innerWidth;
		Object.assign(window, { innerWidth: 1400 });
		const view = await dom.mount(<Dock tab="files" onClose={() => {}} />);
		const aside = view.query("aside.dock")!;
		const handle = view.query(".dock-resize")!;

		await view.act(() => {
			handle.dispatchEvent(Object.assign(makeEvent("pointerdown"), { button: 0, pointerId: 1 }));
			handle.dispatchEvent(Object.assign(makeEvent("pointermove"), { clientX: 700 }));
			handle.dispatchEvent(makeEvent("lostpointercapture"));
		});
		expect(aside.style.width).toBe("700px");

		// Subsequent pointermove after lostpointercapture should be ignored.
		await view.act(() => {
			handle.dispatchEvent(Object.assign(makeEvent("pointermove"), { clientX: 600 }));
		});
		expect(aside.style.width).toBe("700px");

		// Shrinking the window re-clamps width to maxWidth (1000 - 272 - 400 = 328).
		await view.act(() => {
			Object.assign(window, { innerWidth: 1000 });
			window.dispatchEvent(makeEvent("resize") as unknown as Event);
		});
		expect(aside.style.width).toBe("328px");

		Object.assign(window, { innerWidth: origWidth });
		await view.unmount();
	});
});
