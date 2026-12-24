import type { AskQuestion, UiRequest, UiResponseBody } from "@omp-web/protocol";
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { type FormDraft, FormRequest } from "./form-request";

interface Props {
	request: UiRequest;
	/** What was entered in this request's form before the dialog was remounted. */
	draft?: FormDraft;
	onDraft?(draft: FormDraft): void;
	onRespond(response: UiResponseBody): void;
}

const HEIGHT_KEY = "omp-web.uireq-height";
const MIN_HEIGHT = 120;
/** The tallest the panel may be dragged: the session header and a strip of transcript stay above it. */
const maxHeight = (): number => Math.max(MIN_HEIGHT, Math.round(window.innerHeight * 0.85));

/** The dragged height cap, or null for the stylesheet's default. */
function storedHeight(): number | null {
	try {
		const n = Number(localStorage.getItem(HEIGHT_KEY));
		return Number.isFinite(n) && n >= MIN_HEIGHT ? n : null;
	} catch {
		return null;
	}
}

function saveHeight(next: number | null): void {
	try {
		if (next === null) localStorage.removeItem(HEIGHT_KEY);
		else localStorage.setItem(HEIGHT_KEY, String(next));
	} catch {
		// storage disabled: the height lasts for this page only
	}
}

/**
 * Answers one omp `extension_ui_request` (select, confirm, input, editor, ask, form). The panel is capped in height
 * and its content scrolls, Cancel (and a form's Submit) staying in view; its top edge drags (or arrow keys move) the
 * cap up and down, remembered per browser; a double click returns it to the default.
 */
export function UiRequestDialog({ request, draft, onDraft, onRespond }: Props): ReactNode {
	const cancel = (): void => onRespond({ cancelled: true });
	const panel = useRef<HTMLDivElement>(null);
	const [height, setHeight] = useState(storedHeight);
	const [, setViewport] = useState(0);
	const dragCleanup = useRef<(() => void) | null>(null);

	useEffect(() => () => dragCleanup.current?.(), []);
	useEffect(() => {
		const onResize = (): void => setViewport(window.innerHeight);
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const max = maxHeight();
	const cap = height === null ? null : Math.min(height, max);
	const current = (): number => panel.current?.offsetHeight ?? cap ?? MIN_HEIGHT;
	const clamp = (n: number): number => Math.min(maxHeight(), Math.max(MIN_HEIGHT, Math.round(n)));

	const onResizeKey = (e: KeyboardEvent<HTMLDivElement>): void => {
		const step = e.shiftKey ? 64 : 24;
		let next: number | null = null;
		if (e.key === "ArrowUp") next = clamp(current() + step);
		else if (e.key === "ArrowDown") next = clamp(current() - step);
		else if (e.key === "Home") next = max;
		else if (e.key === "End") next = MIN_HEIGHT;
		if (next === null) return;
		e.preventDefault();
		setHeight(next);
		saveHeight(next);
	};

	const startResize = (e: PointerEvent<HTMLDivElement>): void => {
		if (e.button !== 0) return;
		e.preventDefault();
		dragCleanup.current?.();
		const handle = e.currentTarget;
		handle.setPointerCapture?.(e.pointerId);
		const startY = e.clientY;
		const startHeight = current();
		let next = startHeight;
		const move = (ev: globalThis.PointerEvent): void => {
			next = clamp(startHeight + startY - ev.clientY);
			setHeight(next);
		};
		const cleanup = (): void => {
			handle.removeEventListener("pointermove", move);
			handle.removeEventListener("pointerup", end);
			handle.removeEventListener("pointercancel", end);
			handle.removeEventListener("lostpointercapture", end);
			dragCleanup.current = null;
		};
		const end = (): void => {
			cleanup();
			saveHeight(next);
		};
		dragCleanup.current = cleanup;
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", end);
		handle.addEventListener("pointercancel", end);
		handle.addEventListener("lostpointercapture", end);
	};

	return (
		<div
			ref={panel}
			className="uireq"
			role="dialog"
			aria-label="omp is asking"
			style={cap === null ? undefined : { maxHeight: cap }}
		>
			<div
				className="uireq-resize"
				role="separator"
				tabIndex={0}
				aria-orientation="horizontal"
				aria-label="Resize the question panel"
				aria-valuemin={MIN_HEIGHT}
				aria-valuemax={max}
				aria-valuenow={cap ?? undefined}
				title="Drag to resize; double-click to reset"
				onPointerDown={startResize}
				onKeyDown={onResizeKey}
				onDoubleClick={() => {
					setHeight(null);
					saveHeight(null);
				}}
			/>
			<div className="uireq-scroll">
				{request.method === "select" && <SelectRequest request={request} onRespond={onRespond} />}
				{request.method === "confirm" && (
					<>
						<div className="uireq-title">{request.title}</div>
						<div className="uireq-body">{request.message}</div>
						<div className="uireq-options">
							<button type="button" className="btn btn--primary" onClick={() => onRespond({ confirmed: true })}>
								Yes
							</button>
							<button type="button" className="btn" onClick={() => onRespond({ confirmed: false })}>
								No
							</button>
						</div>
					</>
				)}
				{(request.method === "input" || request.method === "editor") && (
					<TextRequest request={request} onRespond={onRespond} />
				)}
				{request.method === "ask" && <AskRequest questions={request.questions} onRespond={onRespond} />}
				{request.method === "form" && (
					<FormRequest
						html={request.html}
						images={request.images}
						draft={draft}
						onDraft={onDraft}
						onRespond={onRespond}
					/>
				)}
			</div>
			<div className="uireq-foot">
				<button type="button" className="btn btn--ghost" onClick={cancel}>
					Cancel
				</button>
			</div>
		</div>
	);
}

/**
 * A select. Without a marker every option is a button that answers at once. The ask tool's radio prompt gets radio
 * rows and a Submit; its checkbox prompt is a loop (each toggle is one answer, omp re-asks with the new
 * `checkedIndices`), so a toggle shows at once and locks the rows until the next prompt replaces this one.
 */
function SelectRequest({
	request,
	onRespond,
}: {
	request: Extract<UiRequest, { method: "select" }>;
	onRespond(response: UiResponseBody): void;
}): ReactNode {
	const { options, selectionMarker: marker } = request;
	const markable = marker ? Math.min(request.markableCount ?? options.length, options.length) : 0;
	const checked = new Set(request.checkedIndices);
	const initial = request.initialIndex;
	const [picked, setPicked] = useState(
		marker === "radio" && initial !== undefined && initial >= 0 && initial < markable ? initial : undefined,
	);
	const [toggled, setToggled] = useState<number>();
	const descriptions = options.map((_, i) => request.optionDetails?.[i]?.description);
	return (
		<>
			<div className="uireq-title">{request.title}</div>
			{markable > 0 && (
				<div className="uireq-q" role={marker === "radio" ? "radiogroup" : "group"} aria-label={request.title}>
					{options.slice(0, markable).map((option, i) => (
						<label key={option} className="uireq-opt">
							<input
								type={marker}
								name={request.id}
								checked={marker === "radio" ? picked === i : checked.has(i) !== (toggled === i)}
								disabled={toggled !== undefined}
								onChange={() => {
									if (marker === "radio") return setPicked(i);
									setToggled(i);
									onRespond({ value: option });
								}}
							/>
							{option}
							{descriptions[i] && <span className="faint"> — {descriptions[i]}</span>}
						</label>
					))}
				</div>
			)}
			<div className="uireq-options">
				{marker === "radio" && (
					<button
						type="button"
						className="btn btn--primary"
						disabled={picked === undefined}
						onClick={() => picked !== undefined && onRespond({ value: options[picked]! })}
					>
						Submit
					</button>
				)}
				{options.slice(markable).map((option, j) => (
					<button
						key={option}
						type="button"
						className={marker === "checkbox" ? "btn btn--primary" : "btn"}
						disabled={toggled !== undefined}
						onClick={() => onRespond({ value: option })}
					>
						{option}
						{descriptions[markable + j] && <span className="faint"> — {descriptions[markable + j]}</span>}
					</button>
				))}
			</div>
		</>
	);
}

function TextRequest({
	request,
	onRespond,
}: {
	request: Extract<UiRequest, { method: "input" | "editor" }>;
	onRespond(response: UiResponseBody): void;
}): ReactNode {
	const [text, setText] = useState(request.method === "editor" ? (request.prefill ?? "") : "");
	return (
		<>
			<div className="uireq-title">{request.title}</div>
			{request.method === "editor" ? (
				<textarea
					className="composer-input"
					rows={6}
					value={text}
					onChange={e => setText(e.target.value)}
					name="editor"
					aria-label={request.title}
				/>
			) : (
				<input
					className="uireq-input"
					type={request.secret ? "password" : "text"}
					value={text}
					placeholder={request.placeholder}
					onChange={e => setText(e.target.value)}
					name="input"
					aria-label={request.title}
				/>
			)}
			<div className="uireq-options uireq-submit">
				<button type="button" className="btn btn--primary" onClick={() => onRespond({ value: text })}>
					Submit
				</button>
			</div>
		</>
	);
}

interface Answer {
	selected: string[];
	custom: string;
}

function AskRequest({
	questions,
	onRespond,
}: {
	questions: AskQuestion[];
	onRespond(response: UiResponseBody): void;
}): ReactNode {
	const [answers, setAnswers] = useState<Record<string, Answer>>({});
	const get = (id: string): Answer => answers[id] ?? { selected: [], custom: "" };
	const toggle = (q: AskQuestion, label: string): void => {
		const cur = get(q.id);
		const selected = q.multi
			? cur.selected.includes(label)
				? cur.selected.filter(l => l !== label)
				: [...cur.selected, label]
			: [label];
		setAnswers({ ...answers, [q.id]: { ...cur, selected } });
	};
	const complete = questions.every(q => get(q.id).selected.length > 0 || get(q.id).custom.trim() !== "");
	return (
		<>
			{questions.map(q => (
				<fieldset key={q.id} className="uireq-q">
					<legend>{q.header ? `${q.header}: ${q.question}` : q.question}</legend>
					{q.options.map((o, i) => (
						<label key={o.label} className="uireq-opt">
							<input
								type={q.multi ? "checkbox" : "radio"}
								name={q.id}
								checked={get(q.id).selected.includes(o.label)}
								onChange={() => toggle(q, o.label)}
							/>
							{o.label}
							{q.recommended === i && <span className="chip">recommended</span>}
							{o.description && <span className="faint"> — {o.description}</span>}
						</label>
					))}
					<input
						className="uireq-input"
						placeholder="Other…"
						value={get(q.id).custom}
						onChange={e => setAnswers({ ...answers, [q.id]: { ...get(q.id), custom: e.target.value } })}
						name={`${q.id}-other`}
						aria-label={`Other answer for ${q.header ? `${q.header}: ${q.question}` : q.question}`}
					/>
				</fieldset>
			))}
			<div className="uireq-options uireq-submit">
				<button
					type="button"
					className="btn btn--primary"
					disabled={!complete}
					onClick={() =>
						onRespond({
							answers: questions.map(q => {
								const a = get(q.id);
								return {
									id: q.id,
									selectedOptions: a.selected,
									...(a.custom.trim() ? { customInput: a.custom.trim() } : {}),
								};
							}),
						})
					}
				>
					Submit
				</button>
			</div>
		</>
	);
}
