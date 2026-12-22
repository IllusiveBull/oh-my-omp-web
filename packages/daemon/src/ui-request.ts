import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { MAX_MESSAGE_IMAGE_CHARS, type UiRequest, type UiResponseBody, type WidgetPlacement } from "@omp-web/protocol";
import { readLocalImageAttachment } from "./antigravity-read";
import { MAX_WIRE_PAYLOAD_BYTES } from "./wire-entries";

export type MappedUiRequest =
	| { kind: "request"; request: UiRequest }
	| { kind: "cancel"; targetId: string }
	| { kind: "notify"; level: "info" | "warning" | "error"; message: string }
	| { kind: "status"; key: string; text: string | null }
	| { kind: "widget"; key: string; lines: string[] | null; placement: WidgetPlacement }
	| { kind: "title"; title: string }
	| { kind: "editor_text"; text: string }
	| { kind: "open_url"; url: string; launchUrl?: string; instructions?: string }
	/** A method this daemon does not know (a newer omp): the host cancels it, since omp may be waiting for an answer. */
	| { kind: "unsupported"; id: string; method: string };

/** Bounds on what an extension can make every connected client hold in its session state. */
const MAX_WIDGET_LINES = 100;
const MAX_LINE_CHARS = 2_000;
const MAX_STATUS_CHARS = 500;
/** Headroom reserved for JSON framing and non-image fields of a `form` UI request. */
const FORM_ENVELOPE_HEADROOM = 65_536;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function webUrl(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	try {
		const { protocol } = new URL(value);
		return protocol === "https:" || protocol === "http:" ? value : undefined;
	} catch {
		return undefined;
	}
}

/** True when an `<img src>` names a local path or `file:` URL rather than a web/data/other URI scheme. */
function isLocalImageSrc(src: string): boolean {
	if (!src) return false;
	if (/^file:/i.test(src)) return true;
	if (/^[a-z]:[\\/]/i.test(src)) return true;
	if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return false;
	return true;
}

/** Ensures an SVG document has the SVG namespace (and width/height from viewBox when omitted) for `<img>` rendering. */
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
 * Resolves local `<img src>` paths inside an omp `form` dialog on the host where the session runs and encodes them as
 * `data:image/...;base64,...` URLs, bounded so the serialized UI request stays within {@link MAX_WIRE_PAYLOAD_BYTES}.
 */
export function resolveFormImages(
	html: string,
	cwd: string,
	maxChars = Math.min(
		MAX_MESSAGE_IMAGE_CHARS,
		Math.max(0, MAX_WIRE_PAYLOAD_BYTES - Buffer.byteLength(html, "utf8") - FORM_ENVELOPE_HEADROOM),
	),
): Record<string, string> | undefined {
	let form: ReturnType<typeof parseHtmlForm>;
	try {
		form = parseHtmlForm(html);
	} catch {
		return undefined;
	}
	const images: Record<string, string> = {};
	const seen = new Set<string>();
	let count = 0;
	let remaining = Math.max(0, maxChars);

	for (const { blocks } of [...form.sections, ...form.cards]) {
		for (const block of blocks) {
			if (block.kind !== "image" || seen.has(block.src)) continue;
			seen.add(block.src);
			if (!isLocalImageSrc(block.src)) continue;
			const image = readLocalImageAttachment(block.src, cwd);
			if (!image) continue;
			const base64 =
				image.mimeType === "image/svg+xml"
					? Buffer.from(standaloneSvg(Buffer.from(image.data, "base64").toString("utf8")), "utf8").toString(
							"base64",
						)
					: image.data;
			const dataUrl = `data:${image.mimeType};base64,${base64}`;
			const cost = dataUrl.length + Buffer.byteLength(block.src, "utf8") + 16;
			if (cost > remaining) continue;
			Object.defineProperty(images, block.src, {
				value: dataUrl,
				enumerable: true,
				configurable: true,
				writable: true,
			});
			remaining -= cost;
			count++;
		}
	}
	return count > 0 ? images : undefined;
}

/**
 * omp `extension_ui_request` -> protocol. The `UiRequest` arms are structurally copied from `RpcExtensionUIRequest`
 * (the web package cannot import coding-agent types); every arm is built field-by-field from the upstream type
 * here, so a renamed or retyped upstream field fails this file's typecheck.
 */
export function mapUiRequest(req: RpcExtensionUIRequest, options?: { cwd?: string }): MappedUiRequest {
	switch (req.method) {
		case "select":
			return {
				kind: "request",
				request: {
					id: req.id,
					method: "select",
					title: req.title,
					options: req.options,
					optionDetails: req.optionDetails,
					initialIndex: req.initialIndex,
					selectionMarker: req.selectionMarker,
					checkedIndices: req.checkedIndices,
					markableCount: req.markableCount,
					timeout: req.timeout,
				},
			};
		case "confirm":
			return {
				kind: "request",
				request: { id: req.id, method: "confirm", title: req.title, message: req.message, timeout: req.timeout },
			};
		case "input":
			return {
				kind: "request",
				request: {
					id: req.id,
					method: "input",
					title: req.title,
					placeholder: req.placeholder,
					secret: req.secret,
					timeout: req.timeout,
				},
			};
		case "editor":
			return {
				kind: "request",
				request: {
					id: req.id,
					method: "editor",
					title: req.title,
					prefill: req.prefill,
					promptStyle: req.promptStyle,
				},
			};
		case "ask":
			return {
				kind: "request",
				request: { id: req.id, method: "ask", questions: req.questions, timeout: req.timeout },
			};
		case "form": {
			const images = options?.cwd ? resolveFormImages(req.html, options.cwd) : undefined;
			return {
				kind: "request",
				request: {
					id: req.id,
					method: "form",
					html: req.html,
					...(images ? { images } : {}),
					timeout: req.timeout,
				},
			};
		}
		case "cancel":
			return { kind: "cancel", targetId: req.targetId };
		case "notify":
			return { kind: "notify", level: req.notifyType ?? "info", message: req.message };
		case "setStatus":
			return {
				kind: "status",
				key: req.statusKey,
				text: req.statusText === undefined ? null : req.statusText.slice(0, MAX_STATUS_CHARS),
			};
		case "setWidget":
			return {
				kind: "widget",
				key: req.widgetKey,
				lines:
					req.widgetLines === undefined
						? null
						: req.widgetLines.slice(0, MAX_WIDGET_LINES).map(line => line.slice(0, MAX_LINE_CHARS)),
				placement: req.widgetPlacement ?? "aboveEditor",
			};
		case "setTitle":
			return { kind: "title", title: req.title.slice(0, MAX_STATUS_CHARS) };
		case "set_editor_text":
			return { kind: "editor_text", text: req.text };
		case "open_url": {
			// Only web URLs may ever become a link in a browser: `javascript:`, `file:` and friends are refused here, once.
			const url = webUrl(req.url);
			if (url === undefined) {
				return {
					kind: "notify",
					level: "warning",
					message: `omp asked to open a URL that is not http(s) and was not offered: ${req.url.slice(0, 200)}`,
				};
			}
			return { kind: "open_url", url, launchUrl: webUrl(req.launchUrl), instructions: req.instructions };
		}
		default: {
			// The installed omp updates on its own and can be newer than the pinned submodule.
			const unknown = req as { id: string; method: unknown };
			return { kind: "unsupported", id: unknown.id, method: String(unknown.method) };
		}
	}
}

export function toRpcUiResponse(id: string, body: UiResponseBody): RpcExtensionUIResponse {
	if ("value" in body) return { type: "extension_ui_response", id, value: body.value };
	if ("confirmed" in body) return { type: "extension_ui_response", id, confirmed: body.confirmed };
	if ("answers" in body) return { type: "extension_ui_response", id, answers: body.answers };
	if ("data" in body) return { type: "extension_ui_response", id, data: body.data };
	return { type: "extension_ui_response", id, cancelled: true };
}
