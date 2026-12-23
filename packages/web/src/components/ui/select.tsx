import { ChevronDown } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { ChipMenu } from "../chip-menu";

export interface SelectOption {
	value: string;
	label: string;
	title?: string;
	disabled?: boolean;
}

interface Props {
	/** Accessible name; the chosen option is announced after it. */
	label: string;
	value: string;
	options: readonly SelectOption[];
	/** Shown while `value` is none of the options. */
	placeholder?: string;
	disabled?: boolean;
	/** Called with a value other than the current one. */
	onChange(value: string): void;
}

/** Keys typed within this time of each other search for one text. */
const TYPE_AHEAD_MS = 500;

/** The open list; it takes the focus at the chosen option, else the first. */
function OptionList({ label, value, options, onPick }: Omit<Props, "onChange"> & { onPick(value: string): void }) {
	const list = useRef<HTMLDivElement>(null);
	// Not a layout effect: focusing scrolls the option into view, so ChipMenu has to place the popover first.
	useEffect(() => {
		const target =
			list.current?.querySelector<HTMLElement>("[aria-selected=true]") ??
			list.current?.querySelector<HTMLElement>("[role=option]");
		target?.focus();
	}, []);
	return (
		<div ref={list} className="chip-list" role="listbox" aria-label={label}>
			{options.map(option => (
				<button
					key={option.value}
					type="button"
					role="option"
					tabIndex={-1}
					aria-selected={option.value === value}
					className="chip-option"
					title={option.title}
					disabled={option.disabled}
					onClick={() => onPick(option.value)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}

/**
 * A choice of one option, in place of a native `<select>`, with its keys: arrows, Home, End, type-ahead, Enter, Escape.
 * Never inside a `<label>`: that would send clicks on the popover's scrim and padding to the trigger.
 */
export function Select({ label, value, options, placeholder = "", disabled, onChange }: Props): ReactNode {
	const root = useRef<HTMLDivElement>(null);
	const typed = useRef({ text: "", at: 0 });
	const shown = options.find(option => option.value === value)?.label ?? placeholder;

	const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
		const trigger = e.currentTarget.querySelector<HTMLButtonElement>("[aria-haspopup]")!;
		const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
		if (trigger.getAttribute("aria-expanded") !== "true") {
			if (step === 0) return;
			e.preventDefault();
			trigger.click();
			return;
		}
		if (e.key === "Tab") {
			// Closed and back on the trigger, the browser (or the dialog's focus trap) moves on from there.
			trigger.focus();
			trigger.click();
			return;
		}
		const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=option]")].filter(
			item => !item.disabled,
		);
		const at = items.indexOf(e.target as HTMLButtonElement);
		let next: HTMLButtonElement | undefined;
		if (step !== 0) next = at < 0 ? items.at(step > 0 ? 0 : -1) : items[at + step];
		else if (e.key === "Home") next = items[0];
		else if (e.key === "End") next = items.at(-1);
		else if (e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
			const text = (e.timeStamp - typed.current.at < TYPE_AHEAD_MS ? typed.current.text : "") + e.key.toLowerCase();
			typed.current = { text, at: e.timeStamp };
			// One letter, or the same one again, steps through its matches; more letters narrow from the current option.
			const cycling = [...text].every(c => c === text[0]);
			const prefix = cycling ? text[0]! : text;
			const start = Math.max(cycling ? at + 1 : at, 0);
			next = [...items.slice(start), ...items.slice(0, start)].find(item =>
				item.textContent?.toLowerCase().startsWith(prefix),
			);
		} else return;
		e.preventDefault();
		next?.focus();
	};

	return (
		<div ref={root} className="select" onKeyDown={onKeyDown}>
			<ChipMenu
				label={
					<>
						<span className="chip-label">{shown}</span>
						<ChevronDown size={14} aria-hidden="true" />
					</>
				}
				title={label}
				ariaLabel={`${label}: ${shown}`}
				buttonClass="btn btn--small"
				haspopup="listbox"
				disabled={disabled}
			>
				{close => (
					<OptionList
						label={label}
						value={value}
						options={options}
						onPick={picked => {
							close();
							root.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
							if (picked !== value) onChange(picked);
						}}
					/>
				)}
			</ChipMenu>
		</div>
	);
}
