import { Tokenizer, tokenizerEncodingForModel } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TokenRateMeter } from "@oh-my-pi/pi-coding-agent/utils/token-rate";
import type { SessionStatus } from "@omp-web/protocol";

type Reading = NonNullable<SessionStatus["tokenRate"]>;

/** Feed omp's working-row meter before the daemon strips deltas and coalesces stream snapshots. */
export class SessionTokenRate {
	#tokenizer: Tokenizer | undefined;
	readonly #meter = new TokenRateMeter(text => (this.#tokenizer ??= new Tokenizer()).countTokens(text));
	#timer: ReturnType<typeof setInterval> | undefined;
	#calibrated = false;
	value: SessionStatus["tokenRate"];

	constructor(
		private readonly now: () => number,
		private readonly publish: (rate: Reading | null) => void,
	) {}

	setModel(model: RpcSessionState["model"]): void {
		if ((this.#tokenizer?.encoding ?? null) !== tokenizerEncodingForModel(model)) {
			this.#tokenizer = new Tokenizer(model);
		}
	}

	/** Like AgentSession on resume or a branch switch, start from the last timed assistant message. */
	seed(branch: readonly SessionEntry[]): void {
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const { duration, usage } = entry.message;
			if (duration === undefined) continue;
			this.#meter.seed(usage.output, duration);
			const rate = this.#meter.rate();
			this.#calibrated = rate !== null;
			this.value = rate === null ? undefined : { value: rate, estimated: false };
			return;
		}
		this.#meter.reset();
		this.#calibrated = false;
		this.value = undefined;
	}

	observe(event: AgentSessionEvent): void {
		if (event.type === "message_start" && event.message.role === "assistant") {
			this.#meter.begin(event.message.timestamp);
			// Sample even through a silent reasoning span, but never age the reading during tool execution.
			this.#timer ??= setInterval(() => this.#sample(), 1000);
			this.#timer.unref?.();
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			const delta = event.assistantMessageEvent;
			if (delta?.type === "text_delta" || delta?.type === "thinking_delta" || delta?.type === "toolcall_delta") {
				this.#meter.push(delta.delta, delta.type, this.now());
			}
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			this.stop();
			const { usage, timestamp, duration } = event.message;
			const output = usage?.output;
			this.#meter.end(output, duration === undefined ? this.now() : timestamp + duration);
			this.#calibrated ||= Number.isFinite(output) && output > 0;
			this.#sample();
		} else if (event.type === "agent_end") {
			this.stop();
		}
	}

	#sample(): void {
		const rate = this.#meter.rate(this.now());
		if (rate === null) {
			// A billed correction can put the meter back below its evidence gate. Don't retain a stale estimate.
			if (!this.value) return;
			this.value = null;
		} else {
			const value = Math.round(rate * 10) / 10;
			const estimated = !this.#calibrated;
			if (this.value?.value === value && this.value.estimated === estimated) return;
			this.value = { value, estimated };
		}
		this.publish(this.value);
	}

	stop(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}
}
