import { describe, expect, test } from "bun:test";
import {
	applySessionsPatch,
	sessionListFrame,
	type GatewaySessionInfo,
	type HeldSessionList,
	type ServerMessage,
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
