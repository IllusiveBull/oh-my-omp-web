import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Sun } from "lucide-react";
import { createRef } from "react";
import { ThemeToggle } from "../src/components/theme-toggle";
import { IconButton } from "../src/components/ui/icon-button";
import { type FakeDom, installFakeDom } from "./fake-dom";

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());

describe("IconButton", () => {
	test("forwards React 19 ref and renders Lucide or custom SVG icons", async () => {
		const lucideRef = createRef<HTMLButtonElement>();
		const customRef = createRef<HTMLButtonElement>();
		const view = await dom.mount(
			<div>
				<IconButton ref={lucideRef} icon={Sun} label="Light mode" />
				<IconButton
					ref={customRef}
					icon={
						<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
							<circle cx="12" cy="12" r="9" />
						</svg>
					}
					label="Custom icon"
				/>
			</div>,
		);
		expect(lucideRef.current?.tagName).toBe("BUTTON");
		expect(lucideRef.current?.getAttribute("aria-label")).toBe("Light mode");
		expect(customRef.current?.tagName).toBe("BUTTON");
		expect(customRef.current?.querySelector("svg circle")).not.toBeNull();
		await view.unmount();
	});
});

describe("ThemeToggle", () => {
	test("renders as an IconButton and cycles system -> light -> dark -> system", async () => {
		const view = await dom.mount(<ThemeToggle />);
		const button = view.query("button.icon-btn");
		expect(button).not.toBeNull();
		expect(button?.getAttribute("aria-label")).toBe("Theme: System. Switch to light");
		await view.click("button.icon-btn");
		expect(button?.getAttribute("aria-label")).toBe("Theme: Light. Switch to dark");
		expect(dom.document.documentElement.dataset.theme).toBe("light");
		await view.click("button.icon-btn");
		expect(button?.getAttribute("aria-label")).toBe("Theme: Dark. Switch to system");
		expect(dom.document.documentElement.dataset.theme).toBe("dark");
		await view.click("button.icon-btn");
		expect(button?.getAttribute("aria-label")).toBe("Theme: System. Switch to light");
		expect(button?.querySelector("svg circle")).not.toBeNull();
		delete dom.document.documentElement.dataset.theme;
		await view.unmount();
	});
});
