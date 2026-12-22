import { LoaderCircle, Square, X } from "lucide-react";
import type { ReactNode } from "react";
import type { ShellCommand } from "../lib/shell-command";
import { stripAnsi } from "../lib/ansi";
import { IconButton } from "./ui/icon-button";

/** A `!` command this client started; it goes away once the transcript shows the command, unless something is left to say. */
export interface ShellRunState extends ShellCommand {
	running: boolean;
	/** Printed while a turn ran: the transcript gets it when that turn ends. */
	output?: string;
	error?: string;
}

export function ShellRun({
	run,
	onStop,
	onDismiss,
}: {
	run: ShellRunState;
	onStop(): void;
	onDismiss(): void;
}): ReactNode {
	return (
		<div className="shell-run" data-testid="shell-run">
			<div className="shell-run-head">
				{run.running && <LoaderCircle size={14} className="shell-run-spin" aria-hidden="true" />}
				<code className="shell-run-command">
					{run.exclude ? "!!" : "!"}
					{run.command}
				</code>
				{run.running ? (
					<IconButton icon={Square} small danger label="Stop command" onClick={onStop} />
				) : (
					<IconButton icon={X} small label="Dismiss" onClick={onDismiss} />
				)}
			</div>
			{run.output !== undefined && (
				<>
					<pre className="shell-run-output">{stripAnsi(run.output) || "(no output)"}</pre>
					<div className="faint">Joins the transcript when the running turn ends.</div>
				</>
			)}
			{run.error && (
				<div className="form-error" role="alert">
					{run.error}
				</div>
			)}
		</div>
	);
}
