import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { followVisualViewport } from "../src/lib/visual-viewport";

type Listener = () => void;

class Target {
	#listeners = new Map<string, Listener[]>();
	addEventListener(type: string, listener: Listener): void {
		this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
	}
	fire(type: string): void {
		for (const listener of this.#listeners.get(type) ?? []) listener();
	}
}

class FakeElement {
	isContentEditable = false;
	constructor(readonly tag: string) {}
	matches(selector: string): boolean {
		return selector.split(",").some(s => s.trim() === this.tag);
	}
}

class FakeViewport extends Target {
	scale = 1;
	offsetTop = 0;
	height = 844;
}

const SCREEN = 844;
const originals = new Map<string, unknown>();
let viewport: FakeViewport;
let win: Target & { innerHeight: number; scrollX: number; scrollY: number; visualViewport: FakeViewport };
let doc: Target & { activeElement: FakeElement | null; visibilityState: string; documentElement: { style: Style } };

class Style {
	props = new Map<string, string>();
	setProperty(name: string, value: string): void {
		this.props.set(name, value);
	}
	removeProperty(name: string): void {
		this.props.delete(name);
	}
}

const vars = (): Record<string, string> => Object.fromEntries(doc.documentElement.style.props);
const focus = (tag: string | null): void => {
	doc.activeElement = tag ? new FakeElement(tag) : null;
	doc.fire(tag ? "focusin" : "focusout");
};

beforeEach(() => {
	jest.useFakeTimers();
	viewport = new FakeViewport();
	win = Object.assign(new Target(), {
		innerHeight: SCREEN,
		scrollX: 0,
		scrollY: 0,
		visualViewport: viewport,
		scrollTo: () => {},
	});
	doc = Object.assign(new Target(), {
		activeElement: null,
		visibilityState: "visible",
		documentElement: { style: new Style() },
	});
	const globals = globalThis as unknown as Record<string, unknown>;
	for (const [key, value] of Object.entries({ window: win, document: doc, HTMLElement: FakeElement })) {
		originals.set(key, globals[key]);
		globals[key] = value;
	}
	followVisualViewport();
});

afterEach(() => {
	jest.useRealTimers();
	const globals = globalThis as unknown as Record<string, unknown>;
	for (const [key, value] of originals) globals[key] = value;
	originals.clear();
});

describe("followVisualViewport", () => {
	test("a tiny viewport reported with nothing focused leaves the shell full screen", () => {
		// iOS resuming from the background: a stale, tiny visual viewport and no resize after it.
		viewport.height = 150;
		doc.fire("visibilitychange");
		viewport.fire("resize");
		expect(vars()).toEqual({});
	});

	test("follows the soft keyboard while an input has focus", () => {
		focus("textarea");
		viewport.height = 500;
		viewport.fire("resize");
		expect(vars()).toEqual({ "--vv-top": "0px", "--vv-bottom": "344px", "--vv-height": "500px" });
	});

	test("a mid-animation reading while editing is corrected without another event", () => {
		focus("textarea");
		viewport.height = 150;
		viewport.fire("resize");
		expect(vars()["--vv-bottom"]).toBe("694px");
		// iOS settles on the real keyboard height but fires nothing.
		viewport.height = 500;
		jest.advanceTimersByTime(1000);
		expect(vars()["--vv-bottom"]).toBe("344px");
	});

	test("clears the insets once the keyboard closes, even without a viewport event", () => {
		focus("input");
		viewport.height = 500;
		viewport.fire("resize");
		focus(null);
		// The viewport has not reported the keyboard closing yet.
		jest.advanceTimersByTime(1000);
		expect(vars()).toEqual({});
	});

	test("pinch zoom leaves the layers alone", () => {
		focus("input");
		viewport.scale = 2;
		viewport.height = 300;
		viewport.fire("resize");
		expect(vars()).toEqual({});
	});
});
