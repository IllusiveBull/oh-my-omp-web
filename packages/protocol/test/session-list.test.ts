import { describe, expect, test } from "bun:test";
import {
	applySessionsPatch,
	applySessionsSync,
	digestSessionList,
	sessionListFrame,
	sessionListSyncFrame,
	type GatewaySessionInfo,
	type HeldSessionList,
	type ServerMessage,
	type SessionsSync,
} from "../src";

const info = (id: string, modifiedAt = 1, title?: string): GatewaySessionInfo => ({
	id,
	sessionId: id,
	access: "free",
	cwd: "/p",
	phase: "stored",
	createdAt: 0,
	modifiedAt,
	aliases: [],
	files: 1,
	threadId: `t-${id}`,
	unread: false,
	...(title ? { title } : {}),
});

/** A browser: applies each frame the gateway would send it for successive lists, as the web client does. */
function browser() {
	let held: HeldSessionList | null = null;
	let list: GatewaySessionInfo[] = [];
	const frames: ServerMessage[] = [];
	return {
		frames,
		get list() {
			return list;
		},
		send(latest: GatewaySessionInfo[]) {
			const result = sessionListFrame("m1", held, latest);
			held = result.held;
			if (result.frame === null) return;
			const frame = JSON.parse(result.frame) as ServerMessage;
			frames.push(frame);
			if (frame.t === "sessions") list = frame.sessions;
			else if (frame.t === "sessions.patch") list = applySessionsPatch(list, frame);
		},
	};
}

describe("session list patches", () => {
	test("the first list goes whole; an unchanged list sends nothing", () => {
		const b = browser();
		b.send([info("a"), info("b")]);
		b.send([info("a"), info("b")]);
		expect(b.frames.map(f => f.t)).toEqual(["sessions"]);
	});

	test("a change carries only the changed entry, and the order only when it moved", () => {
		const b = browser();
		b.send([info("a", 2), info("b", 1)]);
		b.send([info("a", 2, "renamed"), info("b", 1)]);
		expect(b.frames[1]).toEqual({ t: "sessions.patch", m: "m1", upsert: [info("a", 2, "renamed")], remove: [] });

		b.send([info("b", 3), info("a", 2, "renamed")]);
		expect(b.frames[2]).toMatchObject({ upsert: [info("b", 3)], order: ["b", "a"] });
		expect(b.list).toEqual([info("b", 3), info("a", 2, "renamed")]);
	});

	test("added and removed entries land where the gateway lists them", () => {
		const b = browser();
		b.send([info("a"), info("b"), info("c")]);
		b.send([info("a"), info("c")]);
		expect(b.frames[1]).toEqual({ t: "sessions.patch", m: "m1", upsert: [], remove: ["b"] });
		b.send([info("a"), info("new"), info("c")]);
		expect(b.list.map(s => s.id)).toEqual(["a", "new", "c"]);
	});

	test("unchanged entries keep their identity in the browser's list", () => {
		const b = browser();
		b.send([info("a"), info("b")]);
		const before = b.list[1];
		b.send([info("a", 5), info("b")]);
		expect(b.list[1]).toBe(before);
	});
});

describe("session list sync against a list the browser kept", () => {
	const many = (count: number): GatewaySessionInfo[] => Array.from({ length: count }, (_, i) => info(`s${i}`, i));
	/** What the gateway sends a browser that kept `kept` when the list is `latest`, and the list the browser has then. */
	function sync(kept: GatewaySessionInfo[], latest: GatewaySessionInfo[]) {
		// The browser digests what it parsed, possibly read back from its cache: never the gateway's own objects.
		const result = sessionListSyncFrame(digestSessionList("m1", structuredClone(kept)), latest)!;
		const frame = result.frame === null ? null : (JSON.parse(result.frame) as SessionsSync);
		return { frame, held: result.held, list: frame === null ? kept : applySessionsSync(kept, frame) };
	}

	test("a browser that kept the current list is sent nothing", () => {
		const list = many(300);
		const { frame, held } = sync(list, list);
		expect(frame).toBeNull();
		expect([...held.keys()]).toEqual(list.map(s => s.id));
	});

	test("changed, added, removed and reordered entries all reach the browser, in the gateway's order", () => {
		const kept = many(300);
		const latest = [
			info("new", 999),
			...kept
				.filter(s => s.id !== "s7")
				.map(s => (s.id === "s42" ? info("s42", 500, "renamed") : s))
				.toReversed(),
		];
		const { list, frame } = sync(kept, latest);
		expect(list).toEqual(latest);
		// Three entries differ: their buckets go again, not the three hundred.
		expect(frame!.upsert.length).toBeLessThan(30);
		expect(frame!.order).toHaveLength(latest.length);
	});

	test("a change of content alone needs no order, and entries of untouched buckets keep their identity", () => {
		const kept = many(300);
		const latest = kept.map(s => (s.id === "s42" ? info("s42", 500, "renamed") : s));
		const { list, frame } = sync(kept, latest);
		expect(frame!.order).toBeUndefined();
		expect(list).toEqual(latest);
		expect(list.filter((s, i) => s === kept[i]).length).toBeGreaterThan(270);
	});

	test("an empty kept list and an emptied current list both sync", () => {
		expect(sync([], many(40)).list).toEqual(many(40));
		expect(sync(many(40), []).list).toEqual([]);
	});

	test("a list with duplicate ids cannot be synced: it goes whole", () => {
		expect(sessionListSyncFrame(digestSessionList("m1", many(3)), [info("a"), info("a", 2)])).toBeNull();
	});
});
