import {
	MODEL_PRESET_NAME,
	type ModelOption,
	type ModelRolesWire,
	type ModelRoleWire,
	type SessionOptions,
} from "@omp-web/protocol";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useModalFocus } from "../hooks/use-modal-focus";
import { ModelSearch, modelRef } from "../lib/model-search";
import { cacheModelRoles, getCachedModelRoles, invalidateCachedModelRoles } from "../lib/use-model-roles";
import type { DaemonClient } from "../store/daemon-client";
import { ompText, thinkingToken } from "./status-line";
import { IconButton } from "./ui/icon-button";

interface Props {
	client: DaemonClient;
	machine: string;
	sessionId: string;
	/** The session's model and thinking level now. */
	model: string | undefined;
	thinkingLevel: string | undefined;
	/** Sends a slash command to the session (`/switch …`): omp resolves the selector and switches the session. */
	onRun(command: string): Promise<{ ok: boolean; error?: string }>;
	onClose(): void;
}

type EditorState =
	| { kind: "role"; role: string }
	| { kind: "fallback"; key: string; index: number | null }
	| { kind: "new-chain" };

const INHERIT = "inherit";

/** A thinking chip in omp's colour for its level. */
function thinkingStyle(level: string): CSSProperties | undefined {
	const token = thinkingToken(level);
	return token ? { color: ompText(token) } : undefined;
}
const refOf = modelRef;

/** Selector as omp writes it (`formatModelSelectorValue`): `provider/id`, then `:thinking` unless it is `inherit`. */
const selectorOf = (model: string, thinking: string): string =>
	thinking && thinking !== INHERIT ? `${model}:${thinking}` : model;

/** Whether `value` is a provider or prefix wildcard selector (`provider/*` or `openrouter/google/*`). */
export function isWildcardSelector(value: string): boolean {
	const trimmed = value.trim();
	return trimmed.endsWith("/*") && trimmed.length > 2 && !trimmed.startsWith("/") && !/\s/.test(trimmed);
}

/**
 * A role's selector as a model of the list and its thinking setting (`inherit` without a suffix). A model id may hold
 * `:` itself, so a suffix only counts when it is one of that model's thinking settings.
 */
export function parseRoleSelector(
	selector: string,
	models: readonly ModelOption[],
): { model: ModelOption; thinking: string } | null {
	const exact = models.find(m => refOf(m) === selector);
	if (exact) return { model: exact, thinking: INHERIT };
	const colon = selector.lastIndexOf(":");
	if (colon < 0) return null;
	const base = models.find(m => refOf(m) === selector.slice(0, colon));
	const thinking = selector.slice(colon + 1);
	return base?.thinking.some(t => t.value === thinking) ? { model: base, thinking } : null;
}

/** Replaces slot `index` (deduping duplicates) or appends `selector` to a fallback chain. */
export function applyFallbackEdit(chain: readonly string[], index: number | null, selector: string): string[] {
	const next = [...chain];
	if (index !== null && index >= 0 && index < next.length) {
		next[index] = selector;
		for (let i = next.length - 1; i >= 0; i--) {
			if (i !== index && next[i] === selector) next.splice(i, 1);
		}
	} else if (!next.includes(selector)) {
		next.push(selector);
	}
	return next;
}

/**
 * The preset the session is on while it decides roles (omp's `sessionModelPresetInEffect`): one that still exists, or
 * one the session holds edits on.
 */
export function presetInEffect(roles: ModelRolesWire | null): string | undefined {
	const preset = roles?.preset;
	if (!preset) return undefined;
	return Object.hasOwn(roles.presets ?? {}, preset.name) || preset.edited ? preset.name : undefined;
}

/**
 * The roles as the session sees them: on a preset, its edits, then the preset's assignments (`null` unsets a role),
 * then the configured roles.
 */
export function effectiveRoles(roles: ModelRolesWire): ModelRoleWire[] {
	const name = presetInEffect(roles);
	if (name === undefined) return roles.roles;
	const layers = [roles.preset?.edits ?? {}, roles.presets?.[name] ?? {}];
	// Custom roles only the preset assigns come after the configured ones.
	const ids = new Set(roles.roles.map(role => role.id));
	const extra = new Set(layers.flatMap(layer => Object.keys(layer)).filter(id => !ids.has(id)));
	const listed: ModelRoleWire[] = [...roles.roles, ...[...extra].map(id => ({ id, name: id }))];
	return listed.map(role => {
		const layer = layers.find(l => Object.hasOwn(l, role.id));
		if (!layer) return role;
		const { selector: _, ...rest } = role;
		const value = layer[role.id];
		return value ? { ...rest, selector: value } : rest;
	});
}

/** Moves a fallback entry up (`-1`) or down (`1`) by one slot. */
export function moveFallback(chain: readonly string[], index: number, delta: -1 | 1): string[] {
	const target = index + delta;
	if (index < 0 || index >= chain.length || target < 0 || target >= chain.length) return [...chain];
	const next = [...chain];
	[next[index], next[target]] = [next[target]!, next[index]!];
	return next;
}

/** Removes the fallback entry at `index`. */
export function removeFallback(chain: readonly string[], index: number): string[] {
	if (index < 0 || index >= chain.length) return [...chain];
	const next = [...chain];
	next.splice(index, 1);
	return next;
}

/**
 * omp's model hub (`/model` in the terminal UI): the model roles (`default`, `smol`, `slow`, `plan`, `commit`, …) and
 * their `retry.fallbackChains`, which are omp settings shared with every session and the terminal UI. A role or
 * fallback entry is changed by picking a model and its thinking setting (`inherit`, `off`, `auto`, its efforts), or
 * cleared; saved to the global settings, or to the model preset the session is on. Setting the default role also
 * switches this session, as the terminal UI does. Its preset menu switches the session's preset (`/modelpreset switch`
 * / `clear`) and saves the session's roles to it or to another preset (`/modelpreset save`). Switching this session to
 * a role is the status line's role menu.
 */
export function ModelHub({ client, machine, sessionId, model, thinkingLevel, onRun, onClose }: Props): ReactNode {
	const [roles, setRoles] = useState<ModelRolesWire | null>(() => getCachedModelRoles(client, machine));
	const [models, setModels] = useState<ModelOption[] | null>(null);
	const [editor, setEditor] = useState<EditorState | null>(null);
	const [filter, setFilter] = useState("");
	const [picked, setPicked] = useState<ModelOption | null>(null);
	const [pickedWildcard, setPickedWildcard] = useState<string | null>(null);
	const [thinking, setThinking] = useState(INHERIT);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [warning, setWarning] = useState<string | null>(null);
	/** The "Save as" name being typed; null while that form is closed. */
	const [saveAs, setSaveAs] = useState<string | null>(null);
	const sheet = useRef<HTMLDivElement>(null);
	const onModalKeyDown = useModalFocus(sheet);

	const loadRoles = useCallback(async (): Promise<void> => {
		const ack = await client.request(machine, { t: "session.roles", sessionId });
		if (ack.ok) {
			const data = ack.data as ModelRolesWire;
			cacheModelRoles(client, machine, undefined, data);
			setRoles(data);
		} else setError(ack.error);
	}, [client, machine, sessionId]);

	useEffect(() => {
		void loadRoles();
		void client.request(machine, { t: "session.options", sessionId }).then(ack => {
			if (ack.ok) setModels((ack.data as SessionOptions).models);
			else setError(ack.error);
		});
	}, [client, machine, sessionId, loadRoles]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if (e.key !== "Escape") return;
			if (editor !== null) setEditor(null);
			else if (saveAs !== null) setSaveAs(null);
			else onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [editor, saveAs, onClose]);

	/** Opens the editor on the role's current model and thinking, so the thinking alone can be changed. */
	const editRole = (role: string, selector: string | undefined): void => {
		const current = selector && models ? parseRoleSelector(selector, models) : null;
		setEditor({ kind: "role", role });
		setFilter("");
		setPicked(current?.model ?? null);
		setPickedWildcard(null);
		setThinking(current?.thinking ?? INHERIT);
		setError(null);
	};

	/** Opens the editor to replace (`index` >= 0) or append (`index` = null) a fallback entry for `key`. */
	const editFallback = (key: string, index: number | null, selector?: string): void => {
		const current = selector && models ? parseRoleSelector(selector, models) : null;
		setEditor({ kind: "fallback", key, index });
		setFilter("");
		setPicked(current?.model ?? null);
		setPickedWildcard(!current && selector && isWildcardSelector(selector) ? selector : null);
		setThinking(current?.thinking ?? INHERIT);
		setError(null);
	};

	const startNewChain = (): void => {
		setEditor({ kind: "new-chain" });
		setFilter("");
		setPicked(null);
		setPickedWildcard(null);
		setThinking(INHERIT);
		setError(null);
	};

	/** A new model keeps the thinking setting when it offers it too, as the terminal UI's hub does. */
	const pickModel = (pickedModel: ModelOption): void => {
		setPicked(pickedModel);
		setPickedWildcard(null);
		if (!pickedModel.thinking.some(t => t.value === thinking)) setThinking(INHERIT);
	};

	const pickWildcard = (wildcard: string): void => {
		setPicked(null);
		setPickedWildcard(wildcard);
		setThinking(INHERIT);
	};

	const act = async (work: () => Promise<string | null>): Promise<void> => {
		setBusy(true);
		setError(null);
		setWarning(null);
		try {
			setError(await work());
		} finally {
			setBusy(false);
		}
	};

	const preset = presetInEffect(roles);
	const presetNames = useMemo(
		() => Object.keys(roles?.presets ?? {}).sort((a, b) => a.localeCompare(b)),
		[roles?.presets],
	);
	const shownRoles = useMemo(() => (roles ? effectiveRoles(roles) : []), [roles]);

	/** Runs a `/modelpreset` command in the session, then rereads the roles it decides. */
	const runPreset = (command: string): Promise<void> =>
		act(async () => {
			const ran = await onRun(command);
			if (!ran.ok) return ran.error ?? "command failed";
			setEditor(null);
			setSaveAs(null);
			await loadRoles();
			return null;
		});

	const saveAsName = saveAs?.trim() ?? "";
	const saveAsValid = MODEL_PRESET_NAME.test(saveAsName);
	const submitSaveAs = (): void => {
		if (saveAsValid && !busy) void runPreset(`/modelpreset save ${saveAsName}`);
	};

	const saveRole = (role: string, selector: string | null): Promise<void> =>
		act(async () => {
			const ack = await client.request(machine, {
				t: "session.set_role",
				sessionId,
				role,
				selector,
				...(preset !== undefined ? { preset } : {}),
			});
			if (!ack.ok) return ack.error;
			invalidateCachedModelRoles(client, machine);
			const data = ack.data as { warning?: string } | undefined;
			if (data?.warning) setWarning(data.warning);
			setEditor(null);
			await loadRoles();
			if (role === "default" && selector !== null) {
				const switched = await onRun(`/switch ${selector}`);
				if (!switched.ok) return switched.error ?? "switch failed";
			}
			return null;
		});

	const saveFallbackChain = (key: string, chain: string[]): Promise<void> =>
		act(async () => {
			const ack = await client.request(machine, { t: "session.set_fallback_chain", sessionId, key, chain });
			if (!ack.ok) return ack.error;
			invalidateCachedModelRoles(client, machine);
			const data = ack.data as { warning?: string } | undefined;
			if (data?.warning) setWarning(data.warning);
			setEditor(null);
			await loadRoles();
			return null;
		});

	const fallbackChains = roles?.fallbackChains ?? {};

	const modelChainKeys = useMemo(() => {
		const keys = Object.keys(fallbackChains)
			.filter(key => key.includes("/"))
			.sort();
		if (editor?.kind === "fallback" && editor.key.includes("/") && !keys.includes(editor.key)) {
			keys.push(editor.key);
		}
		return keys;
	}, [fallbackChains, editor]);

	const search = useMemo(() => {
		const list = models ?? [];
		const roleModels = [
			...shownRoles.flatMap(role => {
				const parsed = role.selector ? parseRoleSelector(role.selector, list) : null;
				return parsed ? [refOf(parsed.model)] : [];
			}),
			...Object.values(fallbackChains).flatMap(chain =>
				chain.flatMap(entry => {
					const parsed = parseRoleSelector(entry, list);
					return parsed ? [refOf(parsed.model)] : [];
				}),
			),
		];
		return new ModelSearch(list, { roleModels, currentModel: model });
	}, [models, shownRoles, fallbackChains, model]);
	const shown = useMemo(() => search.rank(filter), [search, filter]);
	const pickedRef = picked ? refOf(picked) : null;
	const fallbackSelector = pickedWildcard ?? (pickedRef ? selectorOf(pickedRef, thinking) : null);
	const trimmedFilter = filter.trim();
	const filterWildcard = isWildcardSelector(trimmedFilter) ? trimmedFilter : null;

	const renderFallbackEditor = (
		key: string,
		index: number | null,
		chain: readonly string[],
		label: string,
	): ReactNode => (
		<div className="model-role-editor model-fallback-editor" data-testid="fallback-editor">
			<input
				className="chip-filter"
				name="fallback-model-filter"
				value={filter}
				onChange={e => setFilter(e.target.value)}
				placeholder={models ? `Filter ${models.length} models or type provider/*` : "Loading models…"}
				aria-label={`Filter fallback models for ${label}`}
				autoFocus
			/>
			<div className="chip-list model-role-models" role="listbox" aria-label="Fallback models">
				{filterWildcard && (
					<button
						type="button"
						role="option"
						aria-selected={pickedWildcard === filterWildcard}
						className="chip-option"
						onClick={() => pickWildcard(filterWildcard)}
					>
						{filterWildcard} <span className="faint">(provider wildcard)</span>
					</button>
				)}
				{shown.map(m => (
					<button
						key={refOf(m)}
						type="button"
						role="option"
						aria-selected={pickedWildcard === null && refOf(m) === pickedRef}
						className="chip-option"
						onClick={() => pickModel(m)}
					>
						{refOf(m)}
					</button>
				))}
				{models && shown.length === 0 && !filterWildcard && <div className="faint">No match</div>}
			</div>
			{picked && picked.thinking.length > 0 && (
				<div className="model-role-thinking" role="radiogroup" aria-label="Thinking">
					<span className="faint">Thinking</span>
					{picked.thinking.map(option => (
						<button
							key={option.value}
							type="button"
							role="radio"
							aria-checked={option.value === thinking}
							className={`chip chip--button${option.value === thinking ? " chip--on" : ""}`}
							style={thinkingStyle(option.value)}
							title={option.description}
							onClick={() => setThinking(option.value)}
						>
							{option.label}
						</button>
					))}
				</div>
			)}
			<div className="model-role-save">
				<button
					type="button"
					className="btn btn--primary btn--small"
					disabled={busy || fallbackSelector === null}
					onClick={() =>
						fallbackSelector && void saveFallbackChain(key, applyFallbackEdit(chain, index, fallbackSelector))
					}
				>
					{index === null ? "Add" : "Save"}
					{fallbackSelector ? ` ${fallbackSelector}` : ""}
				</button>
				{index !== null && (
					<button
						type="button"
						className="btn btn--small"
						disabled={busy}
						onClick={() => void saveFallbackChain(key, removeFallback(chain, index))}
					>
						Remove
					</button>
				)}
				<button type="button" className="btn btn--small" disabled={busy} onClick={() => setEditor(null)}>
					Cancel
				</button>
			</div>
		</div>
	);

	const renderFallbackList = (key: string, label: string): ReactNode => {
		const chain = fallbackChains[key] ?? [];
		const addingHere = editor?.kind === "fallback" && editor.key === key && editor.index === null;
		if (chain.length === 0 && !addingHere) return null;
		return (
			<ul className="model-fallbacks" aria-label={`${label} fallbacks`}>
				{chain.map((entry, index) => {
					const editingHere = editor?.kind === "fallback" && editor.key === key && editor.index === index;
					return (
						<li
							key={`${key}:${index}:${entry}`}
							className="model-fallback"
							data-fallback-key={key}
							data-fallback-index={index}
						>
							<div className="model-fallback-row">
								<span className="model-fallback-label">fallback {index + 1}</span>
								<span className="model-fallback-selector mono">{entry}</span>
								<span className="model-fallback-actions">
									{chain.length > 1 && (
										<>
											<IconButton
												icon={ArrowUp}
												label={`Move fallback ${index + 1} up`}
												small
												disabled={busy || index === 0}
												onClick={() => void saveFallbackChain(key, moveFallback(chain, index, -1))}
											/>
											<IconButton
												icon={ArrowDown}
												label={`Move fallback ${index + 1} down`}
												small
												disabled={busy || index === chain.length - 1}
												onClick={() => void saveFallbackChain(key, moveFallback(chain, index, 1))}
											/>
										</>
									)}
									<button
										type="button"
										className={`btn btn--small${editingHere ? " btn--on" : ""}`}
										disabled={busy}
										aria-expanded={editingHere}
										onClick={() => (editingHere ? setEditor(null) : editFallback(key, index, entry))}
									>
										Change
									</button>
									<IconButton
										icon={X}
										label={`Remove fallback ${entry}`}
										small
										danger
										disabled={busy}
										onClick={() => void saveFallbackChain(key, removeFallback(chain, index))}
									/>
								</span>
							</div>
							{editingHere && renderFallbackEditor(key, index, chain, label)}
						</li>
					);
				})}
				{addingHere && (
					<li className="model-fallback model-fallback--adding">
						{renderFallbackEditor(key, null, chain, label)}
					</li>
				)}
			</ul>
		);
	};

	return (
		<div className="handoff-overlay" data-testid="model-hub">
			<div
				ref={sheet}
				className="handoff-sheet model-hub"
				role="dialog"
				aria-modal="true"
				aria-label="Model roles"
				tabIndex={-1}
				onKeyDown={onModalKeyDown}
			>
				<div className="handoff-head">
					<h2>{preset === undefined ? "Global model roles" : `Model roles · ${preset}`}</h2>
					<IconButton icon={X} className="handoff-close" label="Close" onClick={onClose} />
				</div>
				<div className="handoff-title">
					<div>
						This session: <span className="mono">{model ?? "no model"}</span>
						{thinkingLevel && <span className="mono"> · think: {thinkingLevel}</span>}
					</div>
					{roles && (
						<div className="model-preset" data-testid="model-preset">
							<div className="model-preset-row">
								<label className="model-preset-pick">
									<span className="faint">Preset</span>
									<select
										name="model-preset"
										value={preset ?? ""}
										disabled={busy}
										onChange={e =>
											void runPreset(
												e.target.value === ""
													? "/modelpreset clear"
													: `/modelpreset switch ${e.target.value}`,
											)
										}
									>
										<option value="">No preset (global roles)</option>
										{preset !== undefined && !presetNames.includes(preset) && (
											<option value={preset}>{preset} (deleted)</option>
										)}
										{presetNames.map(name => (
											<option key={name} value={name}>
												{name}
											</option>
										))}
									</select>
								</label>
								{preset !== undefined && roles.preset?.edited && (
									<span className="chip model-hub-warning" title="Not saved to the preset yet">
										unsaved edits
									</span>
								)}
								{preset !== undefined && (
									<button
										type="button"
										className="btn btn--small"
										disabled={busy}
										title={`Save this session's roles and thinking level to ${preset}`}
										onClick={() => void runPreset(`/modelpreset save ${preset}`)}
									>
										Save to {preset}
									</button>
								)}
								<button
									type="button"
									className={`btn btn--small${saveAs !== null ? " btn--on" : ""}`}
									disabled={busy}
									aria-expanded={saveAs !== null}
									onClick={() => setSaveAs(saveAs === null ? "" : null)}
								>
									<Plus size={12} aria-hidden="true" /> Save as preset
								</button>
							</div>
							{saveAs !== null && (
								<div className="model-role-save">
									<input
										name="model-preset-name"
										value={saveAs}
										onChange={e => setSaveAs(e.target.value)}
										onKeyDown={e => {
											if (e.key === "Enter") submitSaveAs();
										}}
										placeholder="New or existing preset name"
										aria-label="Preset name"
										list="model-preset-names"
										autoComplete="off"
										autoFocus
									/>
									<datalist id="model-preset-names">
										{presetNames.map(name => (
											<option key={name} value={name} />
										))}
									</datalist>
									<button
										type="button"
										className="btn btn--primary btn--small"
										disabled={busy || !saveAsValid}
										onClick={submitSaveAs}
									>
										{presetNames.includes(saveAsName) ? `Overwrite ${saveAsName}` : "Create"}
									</button>
									<button
										type="button"
										className="btn btn--small"
										disabled={busy}
										onClick={() => setSaveAs(null)}
									>
										Cancel
									</button>
									{saveAsName !== "" && !saveAsValid && (
										<span className="model-hub-warning">Use a letter, then letters, digits, - or _.</span>
									)}
								</div>
							)}
						</div>
					)}
					<div className="model-hub-warning">
						{preset === undefined
							? "Changes save to global settings. Project settings can override roles."
							: `Changes save to preset ${preset} in global settings; roles it leaves out come from the global roles.`}{" "}
						Saving the default role also switches this session.
					</div>
				</div>
				<div className="handoff-body">
					{error && (
						<div className="form-error" role="alert">
							{error}
						</div>
					)}
					{warning && <div className="model-hub-warning">{warning}</div>}
					{!roles && !error && <div className="faint">Loading…</div>}
					<ul className="model-roles" aria-label="Model roles">
						{roles &&
							shownRoles.map(role => {
								const editingRole = editor?.kind === "role" && editor.role === role.id;
								const addingFallback =
									editor?.kind === "fallback" && editor.key === role.id && editor.index === null;
								return (
									<li key={role.id} className="model-role" data-role={role.id}>
										<div className="model-role-row">
											<span
												className="model-role-name"
												style={role.color ? { color: ompText(role.color) } : undefined}
											>
												{role.name}
												{role.name.toLowerCase() !== role.id && <span className="faint"> {role.id}</span>}
												{roles.cycle.includes(role.id) && (
													<span className="chip model-role-cycle" title="In omp's quick-switch cycle">
														cycle
													</span>
												)}
											</span>
											<span className={`model-role-selector mono${role.selector ? "" : " faint"}`}>
												{role.selector ?? "unset"}
											</span>
											<span className="model-role-actions">
												<button
													type="button"
													className={`btn btn--small${editingRole ? " btn--on" : ""}`}
													disabled={busy}
													aria-expanded={editingRole}
													onClick={() =>
														editingRole ? setEditor(null) : editRole(role.id, role.selector)
													}
												>
													Change
												</button>
												<button
													type="button"
													className={`btn btn--small${addingFallback ? " btn--on" : ""}`}
													disabled={busy}
													aria-expanded={addingFallback}
													title={`Add retry fallback model for ${role.name}`}
													onClick={() => (addingFallback ? setEditor(null) : editFallback(role.id, null))}
												>
													<Plus size={12} aria-hidden="true" /> Fallback
												</button>
											</span>
										</div>
										{editingRole && (
											<div className="model-role-editor">
												<input
													className="chip-filter"
													name="role-model-filter"
													value={filter}
													onChange={e => setFilter(e.target.value)}
													placeholder={models ? `Filter ${models.length} models` : "Loading models…"}
													aria-label={`Filter models for ${role.name}`}
													autoFocus
												/>
												<div className="chip-list model-role-models" role="listbox" aria-label="Models">
													{shown.map(m => (
														<button
															key={refOf(m)}
															type="button"
															role="option"
															aria-selected={refOf(m) === pickedRef}
															className="chip-option"
															onClick={() => pickModel(m)}
														>
															{refOf(m)}
														</button>
													))}
													{models && shown.length === 0 && <div className="faint">No match</div>}
												</div>
												{picked && picked.thinking.length > 0 && (
													<div className="model-role-thinking" role="radiogroup" aria-label="Thinking">
														<span className="faint">Thinking</span>
														{picked.thinking.map(option => (
															<button
																key={option.value}
																type="button"
																role="radio"
																aria-checked={option.value === thinking}
																className={`chip chip--button${option.value === thinking ? " chip--on" : ""}`}
																style={thinkingStyle(option.value)}
																title={option.description}
																onClick={() => setThinking(option.value)}
															>
																{option.label}
															</button>
														))}
													</div>
												)}
												<div className="model-role-save">
													<button
														type="button"
														className="btn btn--primary btn--small"
														disabled={busy || pickedRef === null}
														onClick={() =>
															pickedRef && void saveRole(role.id, selectorOf(pickedRef, thinking))
														}
													>
														Save{pickedRef ? ` ${selectorOf(pickedRef, thinking)}` : ""}
													</button>
													{role.selector && (
														<button
															type="button"
															className="btn btn--small"
															disabled={busy}
															onClick={() => void saveRole(role.id, null)}
														>
															Clear
														</button>
													)}
												</div>
											</div>
										)}
										{renderFallbackList(role.id, role.name)}
									</li>
								);
							})}
					</ul>
					{roles && (
						<section className="model-chains-section" aria-label="Model fallback chains">
							<div className="model-section-head">
								<h3>Model fallback chains</h3>
								<button
									type="button"
									className={`btn btn--small${editor?.kind === "new-chain" ? " btn--on" : ""}`}
									disabled={busy}
									aria-expanded={editor?.kind === "new-chain"}
									onClick={() => (editor?.kind === "new-chain" ? setEditor(null) : startNewChain())}
								>
									<Plus size={12} aria-hidden="true" /> New chain
								</button>
							</div>
							{editor?.kind === "new-chain" && (
								<div className="model-role-editor" data-testid="new-chain-editor">
									<input
										className="chip-filter"
										name="chain-key-filter"
										value={filter}
										onChange={e => setFilter(e.target.value)}
										placeholder={
											models ? `Pick model or type provider/* (${models.length} models)` : "Loading models…"
										}
										aria-label="Filter models for new fallback chain"
										autoFocus
									/>
									<div className="chip-list model-role-models" role="listbox" aria-label="Models to protect">
										{filterWildcard && (
											<button
												type="button"
												role="option"
												aria-selected={pickedWildcard === filterWildcard}
												className="chip-option"
												onClick={() => pickWildcard(filterWildcard)}
											>
												{filterWildcard} <span className="faint">(provider wildcard)</span>
											</button>
										)}
										{shown.map(m => (
											<button
												key={refOf(m)}
												type="button"
												role="option"
												aria-selected={pickedWildcard === null && refOf(m) === pickedRef}
												className="chip-option"
												onClick={() => pickModel(m)}
											>
												{refOf(m)}
											</button>
										))}
										{models && shown.length === 0 && !filterWildcard && <div className="faint">No match</div>}
									</div>
									<div className="model-role-save">
										{pickedWildcard && (
											<button
												type="button"
												className="btn btn--primary btn--small"
												disabled={busy}
												onClick={() => editFallback(pickedWildcard, null)}
											>
												For {pickedWildcard}
											</button>
										)}
										{picked && (
											<>
												<button
													type="button"
													className="btn btn--primary btn--small"
													disabled={busy}
													onClick={() => editFallback(refOf(picked), null)}
												>
													For {refOf(picked)}
												</button>
												<button
													type="button"
													className="btn btn--small"
													disabled={busy}
													onClick={() => editFallback(`${picked.provider}/*`, null)}
												>
													For {picked.provider}/*
												</button>
											</>
										)}
										<button
											type="button"
											className="btn btn--small"
											disabled={busy}
											onClick={() => setEditor(null)}
										>
											Cancel
										</button>
									</div>
								</div>
							)}
							{modelChainKeys.length === 0 && editor?.kind !== "new-chain" ? (
								<div className="faint model-chains-empty">No model or provider fallback chains configured.</div>
							) : (
								<ul className="model-roles" aria-label="Model fallback chains">
									{modelChainKeys.map(key => {
										const chain = fallbackChains[key] ?? [];
										const addingFallback =
											editor?.kind === "fallback" && editor.key === key && editor.index === null;
										return (
											<li key={key} className="model-role" data-chain-key={key}>
												<div className="model-role-row">
													<span className="model-chain-key mono">{key}</span>
													<span className="model-role-actions">
														<button
															type="button"
															className={`btn btn--small${addingFallback ? " btn--on" : ""}`}
															disabled={busy}
															aria-expanded={addingFallback}
															onClick={() =>
																addingFallback ? setEditor(null) : editFallback(key, null)
															}
														>
															<Plus size={12} aria-hidden="true" /> Fallback
														</button>
														{chain.length > 0 && (
															<button
																type="button"
																className="btn btn--small"
																disabled={busy}
																onClick={() => void saveFallbackChain(key, [])}
															>
																Clear
															</button>
														)}
													</span>
												</div>
												{renderFallbackList(key, key)}
											</li>
										);
									})}
								</ul>
							)}
						</section>
					)}
				</div>
			</div>
		</div>
	);
}
