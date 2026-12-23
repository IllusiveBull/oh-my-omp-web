/**
 * A copy button in the top right corner of every Markdown code block, as on GitHub. Upstream's `Markdown` offers no
 * code-block hook, so, like lib/mermaid.ts, this works on its markup: a MutationObserver finds each `<pre>` anywhere in
 * the page and puts it in a `.md-code` box that also holds the button. The box takes the `<pre>`'s place one for one:
 * StreamingMarkdown tracks its root's child nodes by count.
 */
import { MERMAID_SOURCE } from "../lib/mermaid";
import { copyToClipboard } from "../lib/terminal";
import { COPY_RESET_MS, FAIL_RESET_MS, setButtonState } from "./transcript-times";

const SELECTOR = ".tr-md pre";
const BOX = "md-code";
const LABEL = "Copy code";
const ELEMENT_NODE = 1;

function copyButton(pre: Element): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "md-code-copy";
	setButtonState(button, "copy", LABEL);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const report = (state: "copied" | "failed", ms: number): void => {
		clearTimeout(timer);
		setButtonState(button, state);
		timer = setTimeout(() => setButtonState(button, "copy", LABEL), ms);
	};
	button.addEventListener("click", event => {
		event.stopPropagation();
		// A drawn Mermaid diagram copies its source; code goes without the line break that closes the block.
		const source = pre.getAttribute(MERMAID_SOURCE) ?? pre.textContent ?? "";
		copyToClipboard(source.replace(/\n$/, "")).then(
			() => report("copied", COPY_RESET_MS),
			() => report("failed", FAIL_RESET_MS),
		);
	});
	return button;
}

function take(pre: Element): void {
	if (pre.parentElement?.classList.contains(BOX)) return;
	const box = document.createElement("div");
	box.className = BOX;
	pre.replaceWith(box);
	box.append(pre, copyButton(pre));
}

function scan(root: Element): void {
	if (root.matches(SELECTOR)) take(root);
	else for (const pre of Array.from(root.querySelectorAll(SELECTOR))) take(pre);
}

/** Gives every code block of the page's Markdown a copy button, now and as it appears. */
export function followCodeBlocks(): void {
	new MutationObserver(records => {
		for (const record of records) {
			for (const added of Array.from(record.addedNodes)) {
				if (added.nodeType === ELEMENT_NODE) scan(added as Element);
			}
		}
	}).observe(document.body, { childList: true, subtree: true });
	scan(document.body);
}
