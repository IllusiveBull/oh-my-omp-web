import type { OmpSettingWire } from "@omp-web/protocol";
import { RotateCcw, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useModalFocus } from "../hooks/use-modal-focus";
import type { DaemonClient } from "../store/daemon-client";
import { IconButton } from "./ui/icon-button";

interface Props {
	client: DaemonClient;
	machine: string;
	sessionId: string;
	/** The tab to open (`/agents`: `tasks`). */
	initialTab?: string;
	onClose(): void;
}

const isStructured = (setting: OmpSettingWire): boolean => setting.type === "array" || setting.type === "record";

/** A setting's value as its text field shows it. */
function textOf(setting: OmpSettingWire): string {
	if (setting.value === undefined || setting.value === null) return "";
	return isStructured(setting) ? JSON.stringify(setting.value) : String(setting.value);
}

function Control({
	setting,
	busy,
	onSave,
}: {
	setting: OmpSettingWire;
	busy: boolean;
	onSave(value: string): void;
}): ReactNode {
	const current = textOf(setting);
	const [draft, setDraft] = useState(current);
	useEffect(() => setDraft(current), [current]);
	const { label, options, type } = setting;
	if (setting.credential !== undefined) {
		return (
			<span className="faint" title={`omp config set ${setting.id}`}>
				{setting.credential ? "set" : "not set"} (on the machine only)
			</span>
		);
	}
	if (type === "boolean") {
		const on = setting.value === true;
		return (
			<button
				type="button"
				role="switch"
				className="switch"
				aria-checked={on}
				aria-label={label}
				disabled={busy}
				onClick={() => onSave(String(!on))}
			>
				<span className="switch-thumb" />
			</button>
		);
	}
	if (type === "array" && options) {
		const chosen = Array.isArray(setting.value) ? (setting.value as unknown[]) : [];
		return (
			<div className="setting-choices" role="group" aria-label={label}>
				{options.map(option => {
					const on = chosen.includes(option.value);
					return (
						<button
							key={option.value}
							type="button"
							className={`chip chip--button${on ? " chip--on" : ""}`}
							aria-pressed={on}
							title={option.description}
							disabled={busy}
							onClick={() =>
								onSave(JSON.stringify(on ? chosen.filter(v => v !== option.value) : [...chosen, option.value]))
							}
						>
							{option.label}
						</button>
					);
				})}
			</div>
		);
	}
	if (options && options.length > 0) {
		return (
			<select
				name={setting.id}
				aria-label={label}
				value={current}
				disabled={busy}
				onChange={e => onSave(e.target.value)}
			>
				{!options.some(o => o.value === current) && <option value={current}>{current || "unset"}</option>}
				{options.map(option => (
					<option key={option.value} value={option.value} title={option.description}>
						{option.label}
					</option>
				))}
			</select>
		);
	}
	return (
		<form
			className="setting-edit"
			onSubmit={e => {
				e.preventDefault();
				if (draft !== current) onSave(draft);
			}}
		>
			<input
				name={setting.id}
				aria-label={label}
				type={type === "number" ? "number" : "text"}
				step={type === "number" ? "any" : undefined}
				value={draft}
				placeholder={isStructured(setting) ? "JSON" : "unset"}
				autoComplete="off"
				disabled={busy}
				onChange={e => setDraft(e.target.value)}
			/>
			{draft !== current && (
				<button type="submit" className="btn btn--small btn--primary" disabled={busy}>
					Save
				</button>
			)}
		</form>
	);
}

/** omp's `/settings`: the settings of its menu, written to the machine's global omp settings. */
export function SettingsPanel({ client, machine, sessionId, initialTab, onClose }: Props): ReactNode {
	const [settings, setSettings] = useState<OmpSettingWire[] | null>(null);
	const [tab, setTab] = useState<string | null>(initialTab ?? null);
	const [filter, setFilter] = useState("");
	/** The setting being written. */
	const [busy, setBusy] = useState<string | null>(null);
	/** What came of the last write, below its setting. */
	const [note, setNote] = useState<{ id: string; text: string; failed: boolean } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const sheet = useRef<HTMLDivElement>(null);
	const onModalKeyDown = useModalFocus(sheet);

	useEffect(() => {
		let current = true;
		void client.request(machine, { t: "session.settings", sessionId }).then(ack => {
			if (!current) return;
			if (ack.ok) setSettings((ack.data as { settings: OmpSettingWire[] }).settings);
			else setError(ack.error);
		});
		return () => {
			current = false;
		};
	}, [client, machine, sessionId]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const save = async (id: string, value: string | null): Promise<void> => {
		setBusy(id);
		setNote(null);
		try {
			const ack = await client.request(machine, { t: "session.set_setting", sessionId, key: id, value });
			if (!ack.ok) return setNote({ id, text: ack.error, failed: true });
			const written = ack.data as { value?: unknown; warning?: string };
			setSettings(all => all && all.map(s => (s.id === id ? { ...s, value: written.value } : s)));
			setNote({ id, text: written.warning ?? "Saved.", failed: written.warning !== undefined });
		} finally {
			setBusy(null);
		}
	};

	const tabs = useMemo(() => [...new Set(settings?.map(s => s.tab))], [settings]);
	const query = filter.trim().toLowerCase();
	const active = tab !== null && tabs.includes(tab) ? tab : tabs[0];
	const shown = useMemo(
		() =>
			(settings ?? []).filter(s =>
				query === "" ? s.tab === active : `${s.label} ${s.id} ${s.description}`.toLowerCase().includes(query),
			),
		[settings, query, active],
	);
	const groups = useMemo(
		() => [
			...Map.groupBy(shown, s => (query === "" ? (s.group ?? "") : [s.tab, s.group].filter(Boolean).join(" · "))),
		],
		[shown, query],
	);

	return (
		<div className="handoff-overlay" data-testid="settings-panel">
			<div
				ref={sheet}
				className="handoff-sheet cmd-panel settings-panel"
				role="dialog"
				aria-modal="true"
				aria-label="omp settings"
				tabIndex={-1}
				onKeyDown={onModalKeyDown}
			>
				<div className="handoff-head">
					<h2>omp settings</h2>
					<IconButton icon={X} className="handoff-close" label="Close" onClick={onClose} />
				</div>
				<div className="handoff-title">
					Values as this session's directory sees them. Changes save to the machine's global settings, for every
					session.
				</div>
				<div className="cmd-tabs" role="tablist" aria-label="Setting groups">
					{tabs.map(name => (
						<button
							key={name}
							type="button"
							role="tab"
							aria-selected={query === "" && name === active}
							className={`btn btn--small btn--ghost${query === "" && name === active ? " btn--on" : ""}`}
							onClick={() => {
								setTab(name);
								setFilter("");
							}}
						>
							{name[0]!.toUpperCase() + name.slice(1)}
						</button>
					))}
				</div>
				<div className="handoff-body">
					{error && (
						<div className="form-error" role="alert">
							{error}
						</div>
					)}
					{!settings && !error && <div className="faint">Loading…</div>}
					{settings && (
						<input
							className="chip-filter"
							name="settings-filter"
							value={filter}
							onChange={e => setFilter(e.target.value)}
							placeholder={`Search ${settings.length} settings`}
							aria-label="Search settings"
						/>
					)}
					{settings && shown.length === 0 && <div className="faint">No match</div>}
					{groups.map(([group, members]) => (
						<section key={group} className="setting-group">
							{group !== "" && <h3>{group}</h3>}
							<ul className="cmd-rows">
								{members.map(setting => (
									<li key={setting.id} className="cmd-row" data-setting={setting.id}>
										<div className="cmd-row-main">
											<div className="cmd-row-text">
												<span className="cmd-row-title" title={setting.id}>
													{setting.label}
												</span>
												<div className="cmd-row-detail">{setting.description}</div>
												{setting.warning && <div className="model-hub-warning">{setting.warning}</div>}
											</div>
											<div className="setting-control">
												<Control
													setting={setting}
													busy={busy !== null}
													onSave={value => void save(setting.id, value)}
												/>
												{setting.credential === undefined && (
													<IconButton
														icon={RotateCcw}
														small
														label={`Reset ${setting.label} to its default`}
														disabled={busy !== null}
														onClick={() => void save(setting.id, null)}
													/>
												)}
											</div>
										</div>
										{note?.id === setting.id && (
											<div className={note.failed ? "model-hub-warning" : "faint"} role="status">
												{note.text}
											</div>
										)}
									</li>
								))}
							</ul>
						</section>
					))}
				</div>
			</div>
		</div>
	);
}
