import {
	type ChoiceField,
	type FormBlock,
	type FormField,
	type FormSpan,
	type HtmlForm,
	parseHtmlForm,
	type SwipeCard,
	type TextField,
} from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import type { FormValue, UiResponseBody } from "@omp-web/protocol";
import { type PointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Select } from "./ui/select";

/** What the human has entered in one field: a choice's checked options and "Other" answer, or a text field's text. */
type FieldState = { checked: ReadonlySet<number>; otherOn: boolean; other: string } | { text: string };

/** What the human has entered in a form so far; kept outside the dialog, it survives the dialog being remounted. */
export interface FormDraft {
	states: readonly FieldState[];
	/** Each card's verdict; undefined while undecided, which submits as skipped. */
	verdicts: readonly (boolean | undefined)[];
}

/** Input types rendered as themselves; anything else is a plain text input (`range` has no visible value, so a number). */
const INPUT_TYPES: Record<string, string> = {
	text: "text",
	email: "email",
	url: "url",
	number: "number",
	range: "number",
	tel: "tel",
	password: "password",
	search: "search",
	date: "date",
	time: "time",
	"datetime-local": "datetime-local",
	month: "month",
	week: "week",
};

function initialState(field: FormField): FieldState {
	if (field.kind === "text") return { text: field.value };
	const checked = new Set(field.options.flatMap((option, index) => (option.checked ? [index] : [])));
	return { checked, otherOn: false, other: "" };
}

/** A field as it was submitted: the options whose values `value` holds checked, any other value as its "Other" text. */
function answeredState(field: FormField, value: FormValue | undefined): FieldState {
	if (field.kind === "text") return { text: value === undefined ? "" : String(value) };
	const values = value === undefined ? [] : Array.isArray(value) ? value : [String(value)];
	const checked = new Set<number>();
	const others: string[] = [];
	for (const entry of values) {
		const index = field.options.findIndex(option => option.value === entry);
		if (index >= 0) checked.add(index);
		else others.push(entry);
	}
	return { checked, otherOn: others.length > 0, other: others.join(", ") };
}

/**
 * The value a field submits, and why omp would reject it, as `@oh-my-pi/pi-coding-agent/tools/html-form/data`
 * (`choiceValue`, `textValue`, `fieldError`) computes them; that module type-imports `@oh-my-pi/pi-ai`, which the web
 * bundle does not carry. Keep in step with it: omp validates the reply with the same rules and fails the whole `ask`
 * call on a mismatch.
 */
function valueOf(field: FormField, state: FieldState): FormValue | undefined {
	if (field.kind === "text") {
		const text = "text" in state ? state.text : "";
		const number = Number(text);
		return (field.type === "number" || field.type === "range") && text.trim() !== "" && Number.isFinite(number)
			? number
			: text;
	}
	if ("text" in state) return undefined;
	const typed = field.other && state.otherOn ? state.other.trim() : undefined;
	const values = field.options.flatMap((option, index) =>
		state.checked.has(index) && !option.disabled ? [option.value] : [],
	);
	if (field.multi && field.options.length > 1) return typed ? [...values, typed] : values;
	return typed || values[0];
}

function fieldError(field: FormField, value: FormValue | undefined): string | undefined {
	if (field.kind === "choice") {
		const empty = value === undefined || (Array.isArray(value) && value.length === 0);
		if (!field.required || !empty) return undefined;
		return field.multi && field.options.length > 1 ? "Select at least one" : "Required";
	}
	const text = value === undefined ? "" : String(value);
	if (text.trim() === "") return field.required ? "Required" : undefined;
	if (field.type === "number" || field.type === "range") {
		const number = Number(text);
		if (!Number.isFinite(number)) return "Enter a number";
		if (field.min !== undefined && number < field.min) return `Must be at least ${field.min}`;
		if (field.max !== undefined && number > field.max) return `Must be at most ${field.max}`;
	}
	if (field.minLength !== undefined && text.length < field.minLength)
		return `Needs at least ${field.minLength} characters`;
	if (field.maxLength !== undefined && text.length > field.maxLength) return `At most ${field.maxLength} characters`;
	if (field.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(text)) return "Enter an email address";
	if (field.type === "url" && !URL.canParse(text)) return "Enter a full URL";
	if (field.pattern) {
		let pattern: RegExp | undefined;
		try {
			pattern = new RegExp(`^(?:${field.pattern})$`, "v");
		} catch {
			// omp ignores a pattern the model wrote wrong
		}
		if (pattern?.test(text) === false) return `Must match ${field.pattern}`;
	}
	return undefined;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** An inline svg as a standalone document: a namespace, and a size from its viewBox when it has none. */
function standaloneSvg(markup: string): string {
	const open = /<svg\b[^>]*>/i.exec(markup)?.[0];
	if (!open) return markup;
	const added: string[] = [];
	if (!/\bxmlns\s*=/i.test(open)) added.push(`xmlns="${SVG_NAMESPACE}"`);
	const box = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(open);
	if (box && !/\swidth\s*=/i.test(open) && !/\sheight\s*=/i.test(open))
		added.push(`width="${box[1]}"`, `height="${box[2]}"`);
	return added.length > 0 ? markup.replace(/<svg\b/i, `<svg ${added.join(" ")}`) : markup;
}

/**
 * omp's `form` dialog (the `ask` tool): the HTML `<form>` parsed with omp's own parser, so the fields, "Other" answers
 * and constraints match what omp validates the reply against. Nothing of the model's markup reaches the DOM as HTML.
 */
export function FormRequest({
	html,
	images,
	draft,
	onDraft,
	onRespond,
}: {
	html: string;
	images?: Readonly<Record<string, string>>;
	/** Where an earlier mount of this same form left off. */
	draft?: FormDraft;
	onDraft?(draft: FormDraft): void;
	onRespond(response: UiResponseBody): void;
}): ReactNode {
	const parsed = useMemo((): HtmlForm | Error => {
		try {
			return parseHtmlForm(html);
		} catch (error) {
			return error instanceof Error ? error : new Error(String(error));
		}
	}, [html]);
	if (parsed instanceof Error) return <div className="uireq-body">This form could not be read: {parsed.message}</div>;
	return <ParsedForm form={parsed} images={images} draft={draft} onDraft={onDraft} onRespond={onRespond} />;
}

function ParsedForm({
	form,
	images,
	draft,
	onDraft,
	onRespond,
}: {
	form: HtmlForm;
	images?: Readonly<Record<string, string>>;
	draft?: FormDraft;
	onDraft?(draft: FormDraft): void;
	onRespond(response: UiResponseBody): void;
}): ReactNode {
	const [states, setStates] = useState(() => draft?.states ?? form.fields.map(initialState));
	const [verdicts, setVerdicts] = useState<FormDraft["verdicts"]>(
		() => draft?.verdicts ?? form.cards.map(() => undefined),
	);
	useEffect(() => onDraft?.({ states, verdicts }), [onDraft, states, verdicts]);
	const [tried, setTried] = useState(false);
	const indexOf = useMemo(() => new Map(form.fields.map((field, index) => [field, index])), [form]);

	const errors = form.fields.map((field, index) =>
		field.name ? fieldError(field, valueOf(field, states[index]!)) : undefined,
	);
	const submit = (): void => {
		if (errors.some(error => error !== undefined)) {
			setTried(true);
			return;
		}
		// Hidden inputs first: a named field of the same name takes precedence, as omp resolves it.
		const data: Record<string, FormValue> = Object.create(null);
		for (const [name, value] of form.hidden) data[name] = value;
		form.fields.forEach((field, index) => {
			if (!field.name) return;
			const value = valueOf(field, states[index]!);
			if (value !== undefined) data[field.name] = value;
		});
		form.cards.forEach((card, index) => {
			const verdict = verdicts[index];
			if (card.name && verdict !== undefined) data[card.name] = verdict;
		});
		onRespond({ data });
	};

	const renderField = (field: FormField, key: number): ReactNode => {
		const index = indexOf.get(field)!;
		return (
			<FieldView
				key={key}
				field={field}
				state={states[index]!}
				error={tried ? errors[index] : undefined}
				onChange={state => setStates(prev => prev.with(index, state))}
			/>
		);
	};

	return (
		<>
			<div className="uireq-form">
				<Sections form={form} images={images} renderField={renderField} />
				{form.cards.map((card, index) => (
					<CardRequest
						key={index}
						card={card}
						images={images}
						verdict={verdicts[index]}
						onChange={verdict => setVerdicts(prev => prev.with(index, verdict))}
					/>
				))}
			</div>
			<div className="uireq-options uireq-submit">
				<button type="button" className="btn btn--primary" onClick={submit}>
					Submit
				</button>
				{form.cards.length > 0 && (
					<span className="uireq-progress">
						{verdicts.filter(verdict => verdict !== undefined).length} of {form.cards.length} answered
					</span>
				)}
			</div>
		</>
	);
}

/**
 * A submitted form kept in the transcript (the `ask` tool card): the same content as the dialog, its fields read-only
 * and showing `data`, what omp received; nothing checked when `data` is null (no answer).
 */
export function FormRecord({
	form,
	data,
}: {
	form: HtmlForm;
	data: Readonly<Record<string, FormValue>> | null;
}): ReactNode {
	const states = useMemo(
		() => form.fields.map(field => answeredState(field, field.name && data ? data[field.name] : undefined)),
		[form, data],
	);
	const indexOf = useMemo(() => new Map(form.fields.map((field, index) => [field, index])), [form]);
	const renderField = (field: FormField, key: number): ReactNode => (
		<FieldView key={key} field={field} state={states[indexOf.get(field)!]!} error={undefined} />
	);
	return (
		<div className="uireq-record">
			<Sections form={form} renderField={renderField} />
			{form.cards.map((card, i) => (
				<CardRecord key={i} card={card} data={data} />
			))}
		</div>
	);
}

/** How far a pointer moves before it is a swipe (sideways) or something else, such as scrolling (up or down). */
const SWIPE_START_PX = 8;
/** How far a card must be dragged for letting go to give its verdict. */
const SWIPE_VERDICT_PX = 72;

/** The click that ends a mouse drag must not press the button or open the image it ends on. */
function swallowNextClick(): void {
	const swallow = (e: MouseEvent): void => {
		e.preventDefault();
		e.stopPropagation();
	};
	// On window: the image viewer takes clicks in the capture phase of the document.
	window.addEventListener("click", swallow, true);
	setTimeout(() => window.removeEventListener("click", swallow, true));
}

/**
 * One `<booldeck>` card to answer: swiped as in omp, left for no and right for yes, or with the button on that side;
 * pressing the chosen button again takes the verdict back.
 */
function CardRequest({
	card,
	images,
	verdict,
	onChange,
}: {
	card: SwipeCard;
	images?: Readonly<Record<string, string>>;
	verdict: boolean | undefined;
	onChange(verdict: boolean | undefined): void;
}): ReactNode {
	const start = useRef<{ pointer: number; x: number; y: number; swiping: boolean } | null>(null);
	/** How far the card is dragged sideways; null while it is not. */
	const [offset, setOffset] = useState<number | null>(null);
	const verdictAt = (dx: number): boolean | undefined => (Math.abs(dx) < SWIPE_VERDICT_PX ? verdict : dx > 0);
	const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
		const from = start.current;
		if (from?.pointer !== e.pointerId) return;
		const dx = e.clientX - from.x;
		if (!from.swiping) {
			const dy = Math.abs(e.clientY - from.y);
			if (Math.max(Math.abs(dx), dy) < SWIPE_START_PX) return;
			if (Math.abs(dx) <= dy) {
				start.current = null;
				return;
			}
			from.swiping = true;
			e.currentTarget.setPointerCapture?.(e.pointerId);
		}
		setOffset(dx);
	};
	const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
		const from = start.current;
		if (from?.pointer !== e.pointerId) return;
		start.current = null;
		if (!from.swiping) return;
		setOffset(null);
		swallowNextClick();
		const next = verdictAt(e.clientX - from.x);
		if (next !== verdict) onChange(next);
	};
	const cancelSwipe = (e: PointerEvent<HTMLDivElement>): void => {
		if (start.current?.pointer !== e.pointerId) return;
		start.current = null;
		setOffset(null);
	};
	// While dragged, the card shows the verdict that letting go would give.
	const shown = offset === null ? verdict : verdictAt(offset);
	const side = (value: boolean, label: string): ReactNode => (
		<button
			type="button"
			className={shown === value ? "btn btn--primary" : "btn"}
			aria-pressed={verdict === value}
			onClick={() => onChange(verdict === value ? undefined : value)}
		>
			{label}
		</button>
	);
	return (
		<div
			className={offset === null ? "uireq-q uireq-card" : "uireq-q uireq-card uireq-card--swiping"}
			role="group"
			style={offset === null ? undefined : { transform: `translateX(${offset}px)` }}
			onPointerDown={e => {
				if (e.button === 0 && start.current === null)
					start.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, swiping: false };
			}}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerUp}
			onPointerCancel={cancelSwipe}
			onLostPointerCapture={e => {
				// A touch starts out captured by the element under it, which loses it to the card as the swipe begins.
				if (e.target === e.currentTarget) cancelSwipe(e);
			}}
			onPointerLeave={cancelSwipe}
			onDragStart={e => e.preventDefault()}
		>
			{card.blocks.map((block, i) =>
				block.kind === "field" ? null : <ContextBlock key={i} block={block} images={images} />,
			)}
			<div className="uireq-options uireq-verdict">
				{side(false, `✗ ${card.no}`)}
				{side(true, `✓ ${card.yes}`)}
			</div>
		</div>
	);
}

/** One `<booldeck>` card and its verdict in `data`; no verdict line when `data` is null (nothing submitted). */
function CardRecord({ card, data }: { card: SwipeCard; data: Readonly<Record<string, FormValue>> | null }): ReactNode {
	const value = card.name && data ? data[card.name] : undefined;
	const answer = value === true ? `✓ ${card.yes}` : value === false ? `✗ ${card.no}` : "— skipped";
	return (
		<div className="uireq-q">
			{card.blocks.map((block, i) => (block.kind === "field" ? null : <ContextBlock key={i} block={block} />))}
			{data && <div className="uireq-answer">{answer}</div>}
		</div>
	);
}

/** The form's sections in document order: fieldsets with their legends, loose content between them. */
function Sections({
	form,
	images,
	renderField,
}: {
	form: HtmlForm;
	images?: Readonly<Record<string, string>>;
	renderField(field: FormField, key: number): ReactNode;
}): ReactNode {
	const renderBlock = (block: FormBlock, key: number): ReactNode =>
		block.kind === "field" ? renderField(block.field, key) : <ContextBlock key={key} block={block} images={images} />;
	return form.sections.map((section, s) =>
		section.fieldset ? (
			<fieldset key={s} className="uireq-q">
				{section.title.length > 0 && (
					<legend>
						<Spans spans={section.title} />
					</legend>
				)}
				{section.blocks.map(renderBlock)}
			</fieldset>
		) : (
			<div key={s} className="uireq-section">
				{section.blocks.map(renderBlock)}
			</div>
		),
	);
}

function Spans({ spans }: { spans: readonly FormSpan[] }): ReactNode {
	return spans.map((span, i) => {
		if (span.style === "code") return <code key={i}>{span.text}</code>;
		if (span.style === "strong") return <strong key={i}>{span.text}</strong>;
		if (span.style === "em") return <em key={i}>{span.text}</em>;
		return span.text;
	});
}

function ContextBlock({
	block,
	images,
}: {
	block: Exclude<FormBlock, { kind: "field" }>;
	images?: Readonly<Record<string, string>>;
}): ReactNode {
	switch (block.kind) {
		case "text":
			return (
				<div className={block.heading ? "uireq-text uireq-title" : "uireq-text"}>
					<Spans spans={block.spans} />
				</div>
			);
		case "list": {
			const items = block.items.map((item, i) => (
				<li key={i}>
					<Spans spans={item} />
				</li>
			));
			return block.ordered ? <ol className="uireq-text">{items}</ol> : <ul className="uireq-text">{items}</ul>;
		}
		case "pre":
			return (
				<pre
					className="uireq-pre"
					// Dragging sideways scrolls long lines; it does not swipe the card they are in.
					onPointerDown={e => {
						if (e.currentTarget.scrollWidth > e.currentTarget.clientWidth) e.stopPropagation();
					}}
				>
					{block.text}
				</pre>
			);
		case "table":
			return (
				<table className="uireq-table">
					<tbody>
						{block.rows.map((row, r) => (
							<tr key={r}>
								{row.map((cell, c) =>
									r < block.headerRows ? (
										<th key={c}>
											<Spans spans={cell} />
										</th>
									) : (
										<td key={c}>
											<Spans spans={cell} />
										</td>
									),
								)}
							</tr>
						))}
					</tbody>
				</table>
			);
		case "image": {
			// Web URLs, inline data URLs, and local paths resolved by the session's daemon into `images` load as <img>;
			// anything unresolved falls back to its alt text.
			const src = images && Object.hasOwn(images, block.src) ? images[block.src]! : block.src;
			return /^(https?:|data:image\/)/i.test(src) ? (
				<img className="uireq-img" src={src} alt={block.alt} />
			) : (
				<div className="faint">[image{block.alt ? `: ${block.alt}` : ""}]</div>
			);
		}
		case "svg":
			// As an <img>, the markup cannot run scripts or reach the page; standaloneSvg adds xmlns when omitted.
			return (
				<img
					className="uireq-img"
					src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(standaloneSvg(block.markup))}`}
					alt={block.alt}
				/>
			);
	}
}

/** One field; read-only (a {@link FormRecord}) without `onChange`. */
function FieldView({
	field,
	state,
	error,
	onChange,
}: {
	field: FormField;
	state: FieldState;
	error: string | undefined;
	onChange?(state: FieldState): void;
}): ReactNode {
	return (
		<div className="uireq-field">
			{field.kind === "text" ? (
				<TextFieldView field={field} text={"text" in state ? state.text : ""} onChange={onChange} />
			) : (
				"checked" in state && <ChoiceFieldView field={field} state={state} onChange={onChange} />
			)}
			{error && <div className="uireq-error">{error}</div>}
		</div>
	);
}

function TextFieldView({
	field,
	text,
	onChange,
}: {
	field: TextField;
	text: string;
	onChange?(state: FieldState): void;
}): ReactNode {
	if (!onChange)
		return (
			<div className="uireq-text-field">
				{field.label.length > 0 && (
					<span className="uireq-text">
						<Spans spans={field.label} />
					</span>
				)}
				<div className="uireq-answer">{text.trim() === "" ? <span className="faint">(no answer)</span> : text}</div>
			</div>
		);
	const common = {
		className: "uireq-input",
		name: field.name,
		value: text,
		placeholder: field.placeholder || undefined,
		required: field.required,
		minLength: field.minLength,
		maxLength: field.maxLength,
	};
	return (
		<label className="uireq-text-field">
			{field.label.length > 0 && (
				<span className="uireq-text">
					<Spans spans={field.label} />
				</span>
			)}
			{field.multiline ? (
				<textarea {...common} rows={Math.max(field.rows, 2)} onChange={e => onChange({ text: e.target.value })} />
			) : (
				<input
					{...common}
					type={INPUT_TYPES[field.type] ?? "text"}
					min={field.min}
					max={field.max}
					pattern={field.pattern}
					onChange={e => onChange({ text: e.target.value })}
				/>
			)}
		</label>
	);
}

function ChoiceFieldView({
	field,
	state,
	onChange,
}: {
	field: ChoiceField;
	state: { checked: ReadonlySet<number>; otherOn: boolean; other: string };
	onChange?(state: FieldState): void;
}): ReactNode {
	const readOnly = !onChange;
	const label = field.label.length > 0 && (
		<span className="uireq-text">
			<Spans spans={field.label} />
		</span>
	);
	// A single <select>: one dropdown, showing a dash when nothing is preselected.
	if (field.select && !field.multi) {
		const current = [...state.checked][0];
		return (
			<div className="uireq-text-field">
				{label}
				<Select
					label={field.label.map(span => span.text).join("") || field.name}
					value={current === undefined ? "" : String(current)}
					options={field.options.map((option, index) => ({
						value: String(index),
						label: option.label.map(span => span.text).join(""),
						disabled: option.disabled,
					}))}
					placeholder="—"
					disabled={readOnly}
					onChange={index => onChange?.({ ...state, checked: new Set([Number(index)]) })}
				/>
			</div>
		);
	}
	// A lone checkbox is a toggle, never an array; radios and checkbox groups get rows.
	const multi = field.multi;
	const toggle = (index: number): void => {
		if (!onChange) return;
		if (!multi) return onChange({ ...state, checked: new Set([index]), otherOn: false });
		const checked = new Set(state.checked);
		if (checked.has(index)) checked.delete(index);
		else checked.add(index);
		onChange({ ...state, checked });
	};
	const inputType = multi ? "checkbox" : "radio";
	// A record's groups must not share a radio group with the live dialog's or another record's of the same name.
	const groupName = readOnly ? undefined : `form-${field.name}`;
	return (
		<div className="uireq-choice" role="group">
			{label}
			{field.options.map((option, index) => (
				<label key={index} className="uireq-opt">
					<input
						type={inputType}
						name={groupName}
						checked={state.checked.has(index)}
						disabled={readOnly || option.disabled}
						onChange={() => toggle(index)}
					/>
					<span>
						<Spans spans={option.label} />
					</span>
				</label>
			))}
			{readOnly && state.otherOn && (
				<label className="uireq-opt uireq-other">
					<input type={inputType} checked disabled />
					<span>Other: {state.other}</span>
				</label>
			)}
			{field.other && !readOnly && (
				<label className="uireq-opt uireq-other">
					<input
						type={inputType}
						name={groupName}
						checked={state.otherOn}
						onChange={() =>
							onChange?.(
								multi ? { ...state, otherOn: !state.otherOn } : { ...state, checked: new Set(), otherOn: true },
							)
						}
					/>
					<input
						className="uireq-input"
						placeholder="Other…"
						value={state.other}
						onChange={e =>
							onChange?.({
								...state,
								other: e.target.value,
								otherOn: e.target.value.trim() !== "",
								checked: multi || e.target.value.trim() === "" ? state.checked : new Set(),
							})
						}
					/>
				</label>
			)}
		</div>
	);
}
