import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySessionEvent, emptySessionView } from "@omp-web/protocol";
import { AntigravityAcpSource } from "../src/antigravity-acp";
import { readLocalFileFallback, resolveLocalPath, stripLeadingDriveSlash } from "../src/antigravity-read";
import { parseAntigravityTranscript } from "../src/antigravity-sessions";
import { HostedSession } from "../src/session";

const dirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		try {
			rmSync(dirs.pop()!, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup on Windows if a child process handle lingers briefly.
		}
	}
});

describe("stripLeadingDriveSlash and resolveLocalPath", () => {
	test("strips a leading slash before Windows drive letters without touching POSIX paths", () => {
		expect(stripLeadingDriveSlash("/C:/Users/me/repo/.agents/hooks.json")).toBe(
			"C:/Users/me/repo/.agents/hooks.json",
		);
		expect(stripLeadingDriveSlash("/c:\\Users\\me\\repo\\a.ts")).toBe("c:\\Users\\me\\repo\\a.ts");
		expect(stripLeadingDriveSlash("C:/Users/me/repo/a.ts")).toBe("C:/Users/me/repo/a.ts");
		expect(stripLeadingDriveSlash("/Users/me/repo/a.ts")).toBe("/Users/me/repo/a.ts");
		expect(stripLeadingDriveSlash("/foo:bar/baz")).toBe("/foo:bar/baz");
	});

	test("resolves /C:/... as an absolute Windows path on win32", () => {
		expect(resolveLocalPath("/C:/Users/me/repo/.agents/hooks.json", "C:\\Users\\me\\repo", "win32")).toBe(
			"C:/Users/me/repo/.agents/hooks.json",
		);
		expect(resolveLocalPath("/c:\\Users\\me\\repo\\a.ts", "D:\\other", "win32")).toBe("c:\\Users\\me\\repo\\a.ts");
		expect(resolveLocalPath("src/a.ts", "C:\\Users\\me\\repo", "win32")).toBe("C:\\Users\\me\\repo\\src\\a.ts");
		expect(resolveLocalPath("/Users/me/repo/a.ts", "/Users/me/repo", "linux")).toBe("/Users/me/repo/a.ts");
	});

	test("readLocalFileFallback reads local files even when passed a leading-slash Windows drive path", () => {
		const dir = tempDir("agy-read-local-");
		const filePath = join(dir, "hooks.json");
		writeFileSync(filePath, '{"ok":true}\n', "utf8");

		const rawPath = process.platform === "win32" ? `/${filePath.replace(/\\/g, "/")}` : filePath;
		const local = readLocalFileFallback(rawPath, dir, {}, { needText: true, needImages: true });
		expect(local).toEqual({ text: '{"ok":true}\n', images: [] });
	});

	test("parseAntigravityTranscript normalizes leading-slash Windows paths on read tool calls", () => {
		const dir = tempDir("agy-read-transcript-");
		const filePath = join(dir, "hooks.json");
		writeFileSync(filePath, '{"hello":"world"}\n', "utf8");

		const acpStylePath = process.platform === "win32" ? `/${filePath.replace(/\\/g, "/")}` : filePath;
		const expectedPath = stripLeadingDriveSlash(acpStylePath);
		const raw = [
			JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Read hooks" }),
			JSON.stringify({
				step_index: 1,
				type: "PLANNER_RESPONSE",
				source: "MODEL",
				tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(acpStylePath) } }],
			}),
			JSON.stringify({
				step_index: 2,
				type: "GENERIC",
				source: "MODEL",
				status: "DONE",
				content: "",
			}),
		].join("\n");

		const parsed = parseAntigravityTranscript(raw, Date.now(), { cwd: dir, hydrateLocalReads: true });
		const assistant = parsed.entries[1];
		const call =
			assistant?.type === "message" && assistant.message.role === "assistant"
				? assistant.message.content.find(c => c.type === "toolCall")
				: undefined;
		expect(call?.type === "toolCall" ? call.arguments.path : undefined).toBe(expectedPath);

		const result = parsed.entries[2];
		expect(result?.type === "message" && result.message.role === "toolResult" ? result.message.content : []).toEqual([
			{ type: "text", text: '{"hello":"world"}\n' },
		]);
	});

	test("AntigravityAcpSource normalizes /C:/... tool locations & titles and hydrates local read content", async () => {
		const dir = tempDir("agy-acp-slash-drive-");
		const filePath = join(dir, "hooks.json");
		writeFileSync(filePath, '{"impeccable":{}}\n', "utf8");
		const acpPath = process.platform === "win32" ? `/${filePath.replace(/\\/g, "/")}` : filePath;
		const expectedPath = stripLeadingDriveSlash(acpPath);

		const scriptPath = join(dir, "fake-agy.ts");
		writeFileSync(
			scriptPath,
			`
const send = (obj: Record<string, unknown>) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sendUpdate = (sessionId: string, update: Record<string, unknown>) =>
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
const targetPath = ${JSON.stringify(acpPath)};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
	buf += chunk;
	for (;;) {
		const idx = buf.indexOf("\\n");
		if (idx < 0) break;
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		if (msg.method === "initialize") {
			send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
		} else if (msg.method === "session/new") {
			send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-win-read" } });
		} else if (msg.method === "session/prompt") {
			sendUpdate("agy-win-read", {
				sessionUpdate: "tool_call",
				toolCallId: "tc-read-win",
				title: "File " + targetPath,
				kind: "read",
				locations: [{ path: targetPath }],
				rawInput: { Path: targetPath },
				status: "in_progress",
			});
			sendUpdate("agy-win-read", {
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-read-win",
				title: "File " + targetPath,
				kind: "read",
				locations: [{ path: targetPath }],
				rawInput: { Path: targetPath },
				status: "completed",
			});
			sendUpdate("agy-win-read", {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Done." },
			});
			send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
		} else if (msg.id !== undefined) {
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		}
	}
});
`,
			"utf8",
		);

		const source = new AntigravityAcpSource({
			binaryPath: process.execPath,
			args: [scriptPath, "acp"],
			cwd: dir,
		});
		await source.start();
		const session = await HostedSession.attach({ source, cwd: dir });
		try {
			let view = emptySessionView;
			const sub = session.subscribe(
				batch => {
					for (const item of batch) view = applySessionEvent(view, item.ev, Date.now());
				},
				0,
				undefined,
			);
			await session.prompt("Read hooks.json");
			await new Promise<void>(resolve => {
				const t = setInterval(() => {
					if (!view.working && view.entries.length >= 4) {
						clearInterval(t);
						resolve();
					}
				}, 15);
			});
			await session.whenSynced();

			const assistant = view.entries.find(e => e.type === "message" && e.message.role === "assistant");
			const readCall =
				assistant?.type === "message" && assistant.message.role === "assistant"
					? assistant.message.content.find(c => c.type === "toolCall" && c.id === "tc-read-win")
					: undefined;
			expect(readCall?.type === "toolCall" ? readCall.arguments.path : undefined).toBe(expectedPath);
			expect(readCall?.type === "toolCall" ? readCall.intent : undefined).toBe(`File ${expectedPath}`);

			const readResult = view.entries.find(
				e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "tc-read-win",
			);
			expect(
				readResult?.type === "message" && readResult.message.role === "toolResult"
					? readResult.message.content
					: [],
			).toEqual([{ type: "text", text: '{"impeccable":{}}\n' }]);

			sub.unsubscribe();
		} finally {
			await session.close();
		}
	});
});
