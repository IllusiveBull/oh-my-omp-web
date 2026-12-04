import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { useRef, useState } from "react";
import { ChipMenu } from "../src/components/chip-menu";
import { Dock } from "../src/components/dock";
import { FileTree } from "../src/components/files/file-tree";
import { ImageViewer } from "../src/components/image-viewer";
import { StatusLine } from "../src/components/status-line";
import { useModalFocus } from "../src/hooks/use-modal-focus";
import { indexStatus } from "../src/lib/files";
import type { FilesSnapshot } from "../src/lib/files-store";
import { type FakeDom, installFakeDom, makeEvent } from "./fake-dom";

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());

function keyEvent(key: string, extra: Record<string, unknown> = {}) {
	return Object.assign(makeEvent("keydown"), { key, ...extra });
}

function ModalHarness() {
	const [open, setOpen] = useState(false);
	const dialogRef = useRef<HTMLDivElement>(null);
	const onKeyDown = useModalFocus(dialogRef, { open });
	return (
		<>
			<button type="button" className="launcher" onClick={() => setOpen(true)}>
				Open
			</button>
			{open && (
				<div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onKeyDown={onKeyDown}>
					<button type="button" className="first" onClick={() => setOpen(false)}>
						First
					</button>
					<button type="button" className="last">
						Last
					</button>
				</div>
			)}
		</>
	);
}

describe("a11y controls", () => {
	test("Dock resize separator supports keyboard ArrowLeft / ArrowRight", async () => {
		const prevWidth = window.innerWidth;
		Object.defineProperty(window, "innerWidth", { value: 1400, configurable: true });
		try {
			const view = await dom.mount(<Dock tab="files" onClose={() => {}} />);
			const sep = view.query(".dock-resize")!;
			expect(sep.getAttribute("role")).toBe("separator");
			expect(sep.getAttribute("tabindex")).toBe("0");
			expect(sep.getAttribute("aria-valuemin")).toBe("320");
			expect(sep.getAttribute("aria-valuemax")).toBe("728");
			const initial = Number(sep.getAttribute("aria-valuenow"));
			await view.act(() => void sep.dispatchEvent(keyEvent("ArrowLeft")));
			expect(Number(sep.getAttribute("aria-valuenow"))).toBe(initial + 16);
			await view.act(() => void sep.dispatchEvent(keyEvent("ArrowRight")));
			expect(Number(sep.getAttribute("aria-valuenow"))).toBe(initial);
			await view.unmount();
		} finally {
			Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true });
		}
	});

	test("useModalFocus moves focus in, traps Tab/Shift+Tab, and restores focus on close", async () => {
		const setActive = (el: unknown): void => {
			Object.defineProperty(dom.document, "activeElement", { value: el, configurable: true });
		};
		const view = await dom.mount(<ModalHarness />);
		const launcher = view.query(".launcher")!;
		let restored = false;
		launcher.focus = () => {
			restored = true;
			setActive(launcher);
		};
		launcher.focus();
		restored = false;
		await view.click(".launcher");

		const dialog = view.query('[role="dialog"]')!;
		const first = view.query(".first")!;
		const last = view.query(".last")!;
		for (const el of [dialog, first, last]) {
			el.focus = () => setActive(el);
		}
		setActive(dialog);

		// Shift+Tab from dialog wraps to last control.
		await view.act(() => void dialog.dispatchEvent(keyEvent("Tab", { shiftKey: true })));
		expect(dom.document.activeElement).toBe(last);

		// Tab from last wraps to first control.
		await view.act(() => void last.dispatchEvent(keyEvent("Tab")));
		expect(dom.document.activeElement).toBe(first);

		// Closing restores focus to the launcher button.
		await view.click(".first");
		expect(restored).toBe(true);
		await view.unmount();
	});

	test("ChipMenu supports haspopup and restores focus to trigger on Escape", async () => {
		const view = await dom.mount(
			<ChipMenu label="Options" title="Options" haspopup="dialog">
				{() => <div>Item</div>}
			</ChipMenu>,
		);
		const trigger = view.query("button.chip")!;
		let focused = false;
		trigger.focus = () => {
			focused = true;
		};
		expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
		await view.click("button.chip");
		expect(view.query(".chip-pop")).not.toBeNull();
		await view.act(() => void dom.document.dispatchEvent(keyEvent("Escape")));
		expect(view.query(".chip-pop")).toBeNull();
		expect(focused).toBe(true);
		await view.unmount();
	});

	test("ChipMenu closes when focusin moves outside the menu", async () => {
		const outside = dom.document.createElement("button");
		dom.document.body.appendChild(outside);
		const view = await dom.mount(
			<ChipMenu label="Options" title="Options">
				{() => (
					<button type="button" className="inside-item">
						Item
					</button>
				)}
			</ChipMenu>,
		);
		await view.click("button.chip");
		expect(view.query(".chip-pop")).not.toBeNull();

		// Focus moving inside the popover keeps it open.
		const inside = view.query(".inside-item")!;
		await view.act(() => void inside.dispatchEvent(makeEvent("focusin")));
		expect(view.query(".chip-pop")).not.toBeNull();

		// Focus moving outside closes it.
		await view.act(() => void outside.dispatchEvent(makeEvent("focusin")));
		expect(view.query(".chip-pop")).toBeNull();
		dom.document.body.removeChild(outside);
		await view.unmount();
	});

	test("ImageViewer wraps the image in a focusable zoom toggle button", async () => {
		const thumb = dom.document.createElement("img");
		thumb.setAttribute("class", "tr-msg-img");
		Object.defineProperty(thumb, "src", { value: "data:image/png;base64,iVBORw0KGgo=", configurable: true });
		Object.assign(thumb, {
			closest: (sel: string) =>
				sel.includes("tr-msg-img")
					? thumb
					: sel.includes("session-transcript")
						? { querySelectorAll: () => [thumb] }
						: null,
		});
		dom.document.body.appendChild(thumb);
		const prevElement = globalThis.Element;
		const prevImg = globalThis.HTMLImageElement;
		const ElCtor = thumb.constructor as typeof Element;
		globalThis.Element = ElCtor;
		globalThis.HTMLImageElement = ElCtor as unknown as typeof HTMLImageElement;
		const view = await dom.mount(<ImageViewer />);
		try {
			await view.act(() => {
				thumb.dispatchEvent(Object.assign(makeEvent("click"), { button: 0 }));
			});
			const zoomBtn = view.query("button.imgv-zoom-toggle");
			expect(zoomBtn).not.toBeNull();
			expect(zoomBtn?.getAttribute("aria-pressed")).toBe("false");
			expect(zoomBtn?.querySelector("img.imgv-img")).not.toBeNull();

			await view.click("button.imgv-zoom-toggle");
			expect(zoomBtn?.getAttribute("aria-pressed")).toBe("true");
			expect(view.query(".imgv-stage--actual")).not.toBeNull();
		} finally {
			globalThis.Element = prevElement;
			globalThis.HTMLImageElement = prevImg;
			dom.document.body.removeChild(thumb);
			await view.unmount();
		}
	});

	test("StatusLine renders as a footer landmark", async () => {
		const view = await dom.mount(
			<StatusLine
				roles={null}
				thinkingLevels={[]}
				status={{
					sessionId: "s1",
					cwd: "/tmp/app",
					model: "claude-sonnet",
					isStreaming: false,
					isCompacting: false,
					queue: { steering: [], followUp: [], liveSteered: 0 },
					todos: [],
				}}
			/>,
		);
		const footer = view.query("footer.status-line");
		expect(footer).not.toBeNull();
		expect(footer?.getAttribute("aria-label")).toBe("Status");
		await view.unmount();
	});

	test("FileTree puts role=treeitem on the focusable button", async () => {
		const snap: FilesSnapshot = {
			dirs: new Map([
				[
					"",
					{
						listing: {
							path: "",
							entries: [{ name: "README.md", kind: "file" }],
							truncated: false,
							scanned: 1,
							ignoreChecked: true,
							ignoredHidden: 0,
						},
						error: null,
						loading: false,
					},
				],
			]),
			expanded: new Set(),
			showIgnored: false,
			offline: false,
			file: {
				path: null,
				mode: "source",
				loading: false,
				error: null,
				content: null,
				target: null,
				signature: null,
				diff: null,
			},
			status: {
				index: indexStatus(null),
				error: null,
				loading: false,
				data: null,
				loaded: true,
			},
		};
		const view = await dom.mount(
			<FileTree snapshot={snap} selected="README.md" onToggle={() => {}} onOpen={() => {}} />,
		);
		const item = view.query('button.files-node-main[role="treeitem"]');
		expect(item).not.toBeNull();
		expect(item?.getAttribute("aria-selected")).toBe("true");
		expect(item?.getAttribute("aria-level")).toBe("1");
		expect(view.query("li.files-node")?.getAttribute("role")).toBe("none");
		await view.unmount();
	});
});
