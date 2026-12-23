import { Markdown } from "@oh-my-pi/collab-web/src/components/transcript/Markdown";
import { ChevronLeft, RotateCw, X } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useModalFocus } from "../hooks/use-modal-focus";
import { stripAnsi } from "../lib/ansi";
import { parseHttpUrl } from "../lib/attention";
import type { PanelAction, PanelField, PanelRow, PanelSection, PanelSpec, PanelValues } from "../lib/command-panels";
import type { ClientRequest, DaemonClient } from "../store/daemon-client";
import { CopyButton } from "./accounts/copy-button";
import { IconButton } from "./ui/icon-button";
import { Select } from "./ui/select";

/** Slash commands may compact, consolidate memory or install plugins before they answer; the daemon gives up after 10 min. */
const COMMAND_TIMEOUT_MS = 620_000;
/** Longer lists get a filter. */
const FILTER_ROWS = 12;

interface Props {
	client: DaemonClient;
	machine: string;
	sessionId: string;
	spec: PanelSpec;
	/** Runs an action that closes the window; its failure is shown in the session. */
	onRun(request: ClientRequest): void;
	onClose(): void;
}

/** Command output as text, its web addresses as links. */
function Output({ text, markdown }: { text: string; markdown?: boolean }): ReactNode {
	if (markdown) {
		return (
			<div className="cmd-output cmd-output--md tr-md">
				<Markdown text={text} />
			</div>
		);
	}
	return (
		<pre className="cmd-output">
			{text.split(/(https?:\/\/[^\s"'<>]+)/).map((part, i) =>
				i % 2 === 1 && parseHttpUrl(part) ? (
					<a key={i} href={part} target="_blank" rel="noreferrer">
						{part}
					</a>
				) : (
					part
				),
			)}
		</pre>
	);
}

function Field({
	field,
	value,
	focus,
	onChange,
}: {
	field: PanelField;
	value: string;
	/** `initial`: where the focus goes when the window opens; `now`: when the form appears in it. */
	focus?: "initial" | "now";
	onChange(value: string): void;
}): ReactNode {
	const { name, label, kind = "text", placeholder, required } = field;
	if (kind === "checkbox") {
		return (
			<label className="cmd-field cmd-field--check">
				<input
					type="checkbox"
					name={name}
					checked={value === "on"}
					onChange={e => onChange(e.target.checked ? "on" : "")}
				/>
				{label}
			</label>
		);
	}
	if (kind === "select") {
		return (
			<div className="cmd-field">
				<span className="cmd-field-label">{label}</span>
				<Select label={label} value={value} options={field.options ?? []} onChange={onChange} />
			</div>
		);
	}
	return (
		<label className="cmd-field">
			<span className="cmd-field-label">{label}</span>
			{kind === "textarea" ? (
				<textarea
					name={name}
					value={value}
					rows={3}
					placeholder={placeholder}
					required={required}
					autoFocus={focus === "now"}
					data-initial-focus={focus === "initial" || undefined}
					onChange={e => onChange(e.target.value)}
				/>
			) : (
				<input
					type={kind}
					step={kind === "number" ? "any" : undefined}
					name={name}
					value={value}
					placeholder={placeholder}
					required={required}
					autoFocus={focus === "now"}
					data-initial-focus={focus === "initial" || undefined}
					autoComplete="off"
					onChange={e => onChange(e.target.value)}
				/>
			)}
		</label>
	);
}

/** An action's fields and its question, with the button that runs it. */
function ActionForm({
	action,
	busy,
	onRun,
	onCancel,
}: {
	action: PanelAction;
	busy: boolean;
	onRun(values: PanelValues): void;
	/** Absent for a form that is always open. */
	onCancel?(): void;
}): ReactNode {
	const fields = action.fields ?? [];
	const [values, setValues] = useState<Record<string, string>>(() =>
		Object.fromEntries(fields.map(f => [f.name, f.options?.[0]?.value ?? ""])),
	);
	/** An always-open form is entered at its first field when it needs one, else at its button: Enter runs it. */
	const entry = !onCancel && fields[0]?.required === true;
	const missing = fields.some(f => f.required && values[f.name]!.trim() === "");
	const submit = (e: FormEvent): void => {
		e.preventDefault();
		if (busy || missing) return;
		onRun(Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value.trim()])));
	};
	return (
		<form className="cmd-form" onSubmit={submit}>
			{action.confirm && <p>{action.confirm}</p>}
			{fields.map((field, i) => (
				<Field
					key={field.name}
					field={field}
					value={values[field.name]!}
					focus={i > 0 ? undefined : onCancel ? "now" : entry ? "initial" : undefined}
					onChange={value => setValues({ ...values, [field.name]: value })}
				/>
			))}
			<div className="cmd-actions">
				<button
					type="submit"
					className={`btn btn--small ${action.danger ? "btn--danger" : "btn--primary"}`}
					disabled={busy || missing}
					data-initial-focus={(!onCancel && !entry) || undefined}
				>
					{action.label}
				</button>
				{onCancel && (
					<button type="button" className="btn btn--small" onClick={onCancel}>
						Cancel
					</button>
				)}
			</div>
		</form>
	);
}

/** The window of a slash command (see `lib/command-panels`): its output as rows or text, and buttons that run it. */
export function CommandPanel({ client, machine, sessionId, spec, onRun, onClose }: Props): ReactNode {
	const [tab, setTab] = useState(spec.initial ?? spec.sections[0]!.id);
	/** A section opened from a row, over its tab. */
	const [inner, setInner] = useState<PanelSection | null>(null);
	const section = inner ?? spec.sections.find(s => s.id === tab)!;
	const [outputs, setOutputs] = useState<readonly string[] | null>(null);
	/** What the last action printed. */
	const [result, setResult] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	/** Label of the action that runs. */
	const [busy, setBusy] = useState<string | null>(null);
	/** The action whose form is open: `row key/label`. */
	const [asking, setAsking] = useState<string | null>(null);
	const [filter, setFilter] = useState("");
	const sheet = useRef<HTMLDivElement>(null);
	const onModalKeyDown = useModalFocus(sheet, { initialFocus: "[data-initial-focus]" });
	/** Reads and actions of a section that is no longer shown must not land in the one that is. */
	const generation = useRef(0);

	const print = useCallback(
		async (command: string): Promise<string> => {
			const ack = await client.request(machine, { t: "session.command", sessionId, command }, COMMAND_TIMEOUT_MS);
			if (!ack.ok) throw new Error(ack.error);
			return stripAnsi((ack.data as { output: string }).output);
		},
		[client, machine, sessionId],
	);

	const load = useCallback(async (): Promise<void> => {
		const current = ++generation.current;
		try {
			const read: string[] = [];
			for (const command of section.load ?? []) read.push(await print(command));
			if (generation.current === current) setOutputs(read);
		} catch (e) {
			if (generation.current === current) setError(e instanceof Error ? e.message : String(e));
		}
	}, [print, section]);

	useEffect(() => {
		setOutputs(null);
		setResult(null);
		setError(null);
		setAsking(null);
		setFilter("");
		void load();
		return () => {
			generation.current++;
		};
	}, [load]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (e.key !== "Escape") return;
			if (asking !== null) setAsking(null);
			else if (inner !== null) setInner(null);
			else onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [asking, inner, onClose]);

	const run = async (action: PanelAction, values: PanelValues): Promise<void> => {
		const made = action.run(values, sessionId);
		if (action.after === "close") {
			onRun(typeof made === "string" ? { t: "session.command", sessionId, command: made, share: true } : made);
			onClose();
			return;
		}
		const current = generation.current;
		setBusy(action.label);
		setError(null);
		setResult(null);
		try {
			let printed = "";
			if (typeof made === "string") printed = await print(made);
			else {
				const ack = await client.request(machine, made);
				if (!ack.ok) throw new Error(ack.error);
			}
			if (generation.current !== current) return;
			setAsking(null);
			setResult(printed.trim() === "" ? "Done." : printed);
			if (action.after !== "show") await load();
		} catch (e) {
			if (generation.current === current) setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(null);
		}
	};

	const rows = useMemo(() => (outputs && section.rows ? section.rows(outputs) : null), [outputs, section]);
	const shown = useMemo(() => {
		const q = filter.trim().toLowerCase();
		return q === "" ? rows : (rows?.filter(r => `${r.title} ${r.detail ?? ""}`.toLowerCase().includes(q)) ?? null);
	}, [rows, filter]);

	/** The buttons of `actions`; the ones that ask something first open their form below. */
	const renderActions = (actions: readonly PanelAction[], owner: string, small: boolean): ReactNode => {
		const open = actions.find(a => asking === `${owner}/${a.label}`);
		return (
			<>
				<div className="cmd-actions">
					{actions.map(action => {
						const key = `${owner}/${action.label}`;
						const asks = action.confirm !== undefined || action.fields !== undefined;
						const look = action.danger ? " btn--danger" : action.primary ? " btn--primary" : "";
						return (
							<button
								key={key}
								type="button"
								className={`btn${small ? " btn--small" : ""}${look}${asking === key ? " btn--on" : ""}`}
								data-initial-focus={(action.primary && owner === "") || undefined}
								disabled={busy !== null}
								aria-expanded={asks ? asking === key : undefined}
								onClick={() => (asks ? setAsking(asking === key ? null : key) : void run(action, {}))}
							>
								{busy === action.label ? `${action.label}…` : action.label}
							</button>
						);
					})}
				</div>
				{open && (
					<ActionForm
						key={asking}
						action={open}
						busy={busy !== null}
						onRun={values => void run(open, values)}
						onCancel={() => setAsking(null)}
					/>
				)}
			</>
		);
	};

	const renderRow = (row: PanelRow): ReactNode => (
		<li key={row.key} className="cmd-row" data-row={row.key}>
			<div className="cmd-row-main">
				<div className="cmd-row-text">
					<span className="cmd-row-title">{row.title}</span>
					{row.badge && <span className={`cmd-badge${row.on ? " cmd-badge--on" : ""}`}>{row.badge}</span>}
					{row.detail && <div className="cmd-row-detail">{row.detail}</div>}
				</div>
				{row.open && (
					<button type="button" className="btn btn--small" onClick={() => setInner(row.open!.section)}>
						{row.open.label}
					</button>
				)}
				{row.actions && row.actions.length > 0 && renderActions(row.actions, row.key, true)}
			</div>
		</li>
	);

	const actions = section.actions ?? [];
	// A window that is one form shows it at once instead of behind a button.
	const form = section.load === undefined ? actions.find(a => a.primary && a.fields) : undefined;
	const others = form ? actions.filter(a => a !== form) : actions;
	const text = outputs?.join("\n\n") ?? "";
	return (
		<div className="handoff-overlay" data-testid="command-panel">
			<div
				ref={sheet}
				className="handoff-sheet cmd-panel"
				role="dialog"
				aria-modal="true"
				aria-label={spec.title}
				tabIndex={-1}
				onKeyDown={onModalKeyDown}
			>
				<div className="handoff-head">
					{inner && <IconButton icon={ChevronLeft} label="Back" onClick={() => setInner(null)} />}
					<h2>{inner ? inner.label : spec.title}</h2>
					{section.load !== undefined && section.load.length > 0 && (
						<IconButton
							icon={RotateCw}
							label="Refresh"
							disabled={busy !== null || outputs === null}
							onClick={() => {
								setError(null);
								void load();
							}}
						/>
					)}
					<IconButton icon={X} className="handoff-close" label="Close" onClick={onClose} />
				</div>
				{!inner && spec.sections.length > 1 && (
					<div className="cmd-tabs" role="tablist" aria-label={spec.title}>
						{spec.sections.map(s => (
							<button
								key={s.id}
								type="button"
								role="tab"
								aria-selected={s.id === tab}
								className={`btn btn--small btn--ghost${s.id === tab ? " btn--on" : ""}`}
								onClick={() => setTab(s.id)}
							>
								{s.label}
							</button>
						))}
					</div>
				)}
				<div className="handoff-body">
					{section.intro && <p className="handoff-note">{section.intro}</p>}
					{error && (
						<div className="form-error cmd-error" role="alert">
							{error}
						</div>
					)}
					{form && (
						<ActionForm
							key={`${section.id}/${form.label}`}
							action={form}
							busy={busy !== null}
							onRun={values => void run(form, values)}
						/>
					)}
					{others.length > 0 && renderActions(others, "", form !== undefined)}
					{result !== null && (
						<div className="cmd-result" role="status">
							<Output text={result} markdown={section.markdown} />
							<CopyButton text={result} />
						</div>
					)}
					{section.load !== undefined && outputs === null && !error && <div className="faint">Loading…</div>}
					{rows && rows.length > FILTER_ROWS && (
						<input
							className="chip-filter"
							name="command-panel-filter"
							value={filter}
							onChange={e => setFilter(e.target.value)}
							placeholder={`Filter ${rows.length} entries`}
							aria-label="Filter entries"
						/>
					)}
					{shown && <ul className="cmd-rows">{shown.map(renderRow)}</ul>}
					{shown?.length === 0 && <div className="faint">No match</div>}
					{outputs && !rows && text !== "" && <Output text={text} markdown={section.markdown} />}
				</div>
			</div>
		</div>
	);
}
