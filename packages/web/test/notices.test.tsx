import "./dom-shim";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Transcript } from "@oh-my-pi/collab-web/src/components/transcript/Transcript";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { NoticeWire } from "@omp-web/protocol";
import { useRef, useState, useSyncExternalStore } from "react";
import { NoticeList } from "../src/components/notice-list";
import { type TranscriptSummary, useTranscriptSummaries } from "../src/components/transcript-summaries";
import { SessionStore } from "../src/store/session-store";
import { type FakeDom, installFakeDom, makeEvent } from "./fake-dom";
import { emptySnapshot, userEntry } from "./fixtures";

let dom: FakeDom;
beforeAll(async () => {
	dom = await installFakeDom();
});
afterAll(() => dom.uninstall());

const notice = (message: string, at: number): NoticeWire => ({ level: "info", message, at });
const LONG = "one\ntwo\nthree\nfour";

function Notices({ store }: { store: SessionStore }) {
	const { view, dismissedNotices } = useSyncExternalStore(store.subscribe, store.getSnapshot);
	return <NoticeList notices={view.notices.filter(n => !dismissedNotices.has(n))} onDismiss={store.dismissNotices} />;
}

describe("NoticeList", () => {
	test("newest first; the newest long one is unfolded, older ones fold, and both can be toggled", async () => {
		const store = new SessionStore("s");
		store.applySnapshot(1, "e", emptySnapshot({ notices: [notice(LONG, 1), notice("short", 2)] }));
		const view = await dom.mount(<Notices store={store} />);
		expect(view.queryAll(".notice-text").map(e => e.textContent)).toEqual(["short", LONG]);
		expect(view.queryAll("[aria-expanded]")).toHaveLength(1); // a short notice has nothing to fold
		expect(view.queryAll(".notice-text--folded").map(e => e.textContent)).toEqual([LONG]);
		await view.click("[aria-expanded=false]");
		expect(view.query(".notice-text--folded")).toBeNull();
		await view.act(() => store.applyEvents([{ seq: 2, ev: { k: "notify", level: "info", message: `${LONG}!` } }]));
		expect(view.query(".notice-text")!.textContent).toBe(`${LONG}!`);
		expect(view.query(".notice-text--folded")).toBeNull();
		await view.unmount();
	});

	test("a dismissed notice stays away when others arrive, the same text said again is shown, and all can go at once", async () => {
		const store = new SessionStore("s");
		store.applySnapshot(1, "e", emptySnapshot({ notices: [notice("a", 1), notice("b", 2)] }));
		const view = await dom.mount(<Notices store={store} />);
		const shown = () => view.queryAll(".notice-text").map(e => e.textContent);
		await view.click("[aria-label=Dismiss]");
		expect(shown()).toEqual(["a"]);
		await view.act(() => store.applyEvents([{ seq: 2, ev: { k: "notify", level: "info", message: "b" } }]));
		expect(shown()).toEqual(["b", "a"]);
		await view.click(".notices-head button");
		expect(view.query(".notices")).toBeNull();
		await view.unmount();
	});
});

const compaction = (id: string, summary: string, shortSummary?: string): SessionEntry => ({
	type: "compaction",
	id,
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	summary,
	shortSummary,
	firstKeptEntryId: "u1",
	tokensBefore: 90_000,
	tokensAfter: 12_000,
});

function Summaries({ entries }: { entries: readonly SessionEntry[] }) {
	const ref = useRef<HTMLDivElement>(null);
	const [summary, setSummary] = useState<TranscriptSummary | null>(null);
	useTranscriptSummaries(ref, entries, setSummary);
	return (
		<>
			<div ref={ref}>
				<Transcript entries={entries} stream={null} streamDone={false} activeTools={new Map()} working={false} />
			</div>
			{summary && (
				<button type="button" className="opened" onClick={() => setSummary(null)}>
					{summary.text}
				</button>
			)}
		</>
	);
}

describe("compaction dividers", () => {
	test("a divider opens the full summary by click or key; one without a summary is not a button", async () => {
		const entries = [userEntry("u1", "hi"), compaction("c0", ""), compaction("c1", "The full story", "Short")];
		const view = await dom.mount(<Summaries entries={entries} />);
		expect(view.queryAll(".tr-divider")).toHaveLength(2);
		expect(view.queryAll(".tr-divider[role=button]")).toHaveLength(1);
		await view.click(".tr-divider[role=button] span");
		expect(view.query(".opened")!.textContent).toBe("The full story");
		await view.click(".opened");
		expect(view.query(".opened")).toBeNull();
		await view.act(() => {
			const key = Object.assign(makeEvent("keydown"), { key: "Enter" });
			view.query(".tr-divider[role=button]")!.dispatchEvent(key);
		});
		expect(view.query(".opened")!.textContent).toBe("The full story");
		await view.unmount();
	});
});
