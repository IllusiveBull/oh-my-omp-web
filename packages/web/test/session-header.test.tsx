import { expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-wire";
import { applySessionEvent, emptySessionView, type SessionEvent } from "@omp-web/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionHeader } from "../src/components/session-header";
import { DaemonClient } from "../src/store/daemon-client";

const noop = () => {};

test("working shows the session rate through message end, tool execution and the next stream, then hides it at idle", () => {
	const client = new DaemonClient("ws://x/ws");
	let view = emptySessionView;
	const render = (...events: SessionEvent[]) => {
		for (const event of events) view = applySessionEvent(view, event, 1000);
		return renderToStaticMarkup(
			<SessionHeader
				client={client}
				machine="m"
				sessionId="s"
				info={undefined}
				view={view}
				readOnly={false}
				toolbar={null}
				onShowList={noop}
				switchAction={{ ok: true, reason: "" }}
				onSwitch={noop}
				outputOnly={false}
				onToggleOutputOnly={noop}
				onOpenModels={noop}
			/>,
		);
	};
	const message: AssistantMessage = {
		role: "assistant",
		model: "m",
		content: [],
		timestamp: 1000,
		stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
	};
	const initial = render({
		k: "state",
		status: {
			sessionId: "s",
			cwd: "/work",
			isStreaming: true,
			isCompacting: false,
			queue: { steering: [], followUp: [], liveSteered: 0 },
			todos: [],
		},
	});
	expect(initial).toContain("working");
	expect(initial).not.toContain(" t/s");
	expect(
		render(
			{ k: "agent", event: { type: "message_start", message } },
			{ k: "status_patch", patch: { tokenRate: { value: 42.7, estimated: true } } },
		),
	).toContain("working ≈42.7 t/s");
	const done = { ...message, usage: { ...message.usage, output: 300 } };
	expect(
		render(
			{ k: "status_patch", patch: { tokenRate: { value: 60, estimated: false } } },
			{ k: "agent", event: { type: "message_end", message: done } },
		),
	).toContain("working 60.0 t/s");
	expect(
		render(
			{ k: "entries", entries: [{ type: "message", id: "a", parentId: null, timestamp: "t", message: done }] },
			{ k: "agent", event: { type: "tool_execution_start", toolCallId: "t", toolName: "read", args: {} } },
		),
	).toContain("working 60.0 t/s");
	expect(render({ k: "agent", event: { type: "message_start", message: { ...message, timestamp: 8000 } } })).toContain(
		"working 60.0 t/s",
	);
	expect(render({ k: "agent", event: { type: "agent_end" } })).not.toContain(" t/s");
});
