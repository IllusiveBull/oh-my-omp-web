import { expect, test } from "bun:test";
import type { AssistantMessage, SessionEntry } from "@oh-my-pi/pi-wire";
import { outputEntries, outputExtent } from "../src/lib/output-only";
import { userEntry } from "./fixtures";

const reply = (
	id: string,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): SessionEntry => ({
	type: "message",
	id,
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	message: {
		role: "assistant",
		model: "m",
		content,
		timestamp: 1,
		stopReason,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
	},
});
const call = { type: "toolCall" as const, id: "t", name: "bash", arguments: {} };
const thinking = { type: "thinking" as const, thinking: "plan" };
const answer = { type: "text" as const, text: "answer" };

test("keeps user messages and reply text; thinking, tool-only and blank replies go, an aborted one stays", () => {
	const user = userEntry("u", "question");
	const plain = reply("plain", [answer]);
	const out = outputEntries([
		user,
		reply("mixed", [thinking, answer, call]),
		reply("tools", [thinking, call], "toolUse"),
		reply("blank", [{ type: "text", text: "\n" }, call], "toolUse"),
		reply("aborted", [thinking], "aborted"),
		plain,
	]);
	expect(out.map(e => e.id)).toEqual(["u", "mixed", "aborted", "plain"]);
	expect(out.map(e => (e.type === "message" ? e.message.content : null))).toEqual([
		"question",
		[answer],
		[],
		[answer],
	]);
	expect(out[0]).toBe(user);
	expect(out[3]).toBe(plain);
});

test("a stripped reply keeps its identity between calls, so its row is not rendered again", () => {
	const entries = [reply("mixed", [thinking, answer])];
	expect(outputEntries(entries)[0]).toBe(outputEntries(entries)[0]!);
});

test("hidden entries at the end do not extend the output, a new answer does", () => {
	const entries = [userEntry("u", "question"), reply("a", [answer])];
	const working = [...entries, reply("b", [call], "toolUse")];
	expect(outputExtent(working)).toBe(outputExtent(entries));
	expect(outputExtent([...working, reply("c", [answer])])).toBe(4);
});
