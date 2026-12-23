import type { QueueWire } from "@omp-web/protocol";
import { ArrowDown, X } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { textKeys } from "../lib/keys";
import { toasts } from "../lib/toasts";
import { IconButton } from "./ui/icon-button";

type QueueAction = (message: string, queue: "steering" | "followUp") => Promise<{ ok: boolean; error?: string }>;

interface Props {
	queue: QueueWire;
	/** Absent: messages cannot be removed. */
	onRemove?: QueueAction;
	/** Takes a message out of the queue and back into the composer. Absent: not offered. */
	onEdit?: QueueAction;
}

/** Messages waiting for the running turn: steering ones (the first `liveSteered` are already sent) and follow-ups. */
export function QueueList({ queue, onRemove, onEdit }: Props): ReactNode {
	/** An edit awaiting its answer: a double click must not take back a second message with the same text. */
	const editing = useRef(false);
	if (queue.steering.length === 0 && queue.followUp.length === 0) return null;
	const steeringKeys = textKeys(queue.steering);
	const followKeys = textKeys(queue.followUp);

	const remove = async (message: string, which: "steering" | "followUp"): Promise<void> => {
		const ack = await onRemove?.(message, which);
		if (ack && !ack.ok) toasts.error(ack.error ?? "remove failed");
	};

	const edit = async (message: string, which: "steering" | "followUp"): Promise<void> => {
		if (!onEdit || editing.current) return;
		editing.current = true;
		try {
			const ack = await onEdit(message, which);
			if (!ack.ok) toasts.error(ack.error ?? "edit failed");
		} finally {
			editing.current = false;
		}
	};

	const row = (key: string, label: string, text: string, which: "steering" | "followUp", removable: boolean) => (
		<li key={key} className="queue-item">
			<span className="chip">{label}</span>
			<span className="queue-text">{text}</span>
			{removable && onEdit && (
				<IconButton
					icon={ArrowDown}
					small
					className="queue-edit"
					label="Move back to the input to edit"
					onClick={() => void edit(text, which)}
				/>
			)}
			{removable && onRemove && (
				<IconButton
					icon={X}
					small
					danger
					className="queue-x"
					label="Remove from queue"
					onClick={() => void remove(text, which)}
				/>
			)}
		</li>
	);

	return (
		<div className="queue">
			<ul>
				{queue.steering.map((text, i) =>
					row(
						`s:${steeringKeys[i]}`,
						i < queue.liveSteered ? "steering (sent)" : "steering",
						text,
						"steering",
						i >= queue.liveSteered,
					),
				)}
				{queue.followUp.map((text, i) => row(`f:${followKeys[i]}`, "follow-up", text, "followUp", true))}
			</ul>
		</div>
	);
}
