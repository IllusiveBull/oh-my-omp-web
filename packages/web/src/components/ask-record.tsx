/**
 * The `ask` tool card's body: the whole form the user was asked, read-only, with their answers checked in it.
 *
 * Upstream's renderer (`collab-web/src/tool-render/tools/ask.tsx`) keeps only each field's question line and the
 * answer's label, so the context the model wrote (paragraphs, tables, pictures) and the options not picked were gone
 * once the dialog closed. Renderers have no host hook and the registry is a constant, but the registry hands out the
 * renderer object itself: replacing its `Body` here changes the ask card everywhere upstream's `ToolView` draws one,
 * keeping upstream's `Summary` and falling back to its `Body` for what this cannot show (errors, a form that does not
 * parse, answers that cannot be matched to fields).
 */
import { Note, ResultText } from "@oh-my-pi/collab-web/src/tool-render/parts";
import { askRenderer } from "@oh-my-pi/collab-web/src/tool-render/tools/ask";
import type { ToolRenderProps, ToolResultLike } from "@oh-my-pi/collab-web/src/tool-render/types";
import { detailsRecord, isRecord, resultTextOf } from "@oh-my-pi/collab-web/src/tool-render/util";
import { type HtmlForm, parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import type { FormValue } from "@omp-web/protocol";
import { type ReactNode, useMemo } from "react";
import { FormRecord } from "./form-request";

const UpstreamBody = askRenderer.Body!;

/**
 * The submitted form data: the JSON object omp's result text carries (`ask-result.md`: a heading line, then the data
 * pretty-printed, then optional option notes). Null when the text holds none.
 */
function answeredData(result: ToolResultLike): Record<string, FormValue> | null {
	const lines = resultTextOf(result).split("\n");
	const start = lines.findIndex(line => line === "{" || line === "{}");
	if (start < 0) return null;
	const end = lines[start] === "{}" ? start : lines.indexOf("}", start);
	if (end < 0) return null;
	try {
		const data: unknown = JSON.parse(lines.slice(start, end + 1).join("\n"));
		return isRecord(data) ? (data as Record<string, FormValue>) : null;
	} catch {
		return null;
	}
}

function AskBody(props: ToolRenderProps): ReactNode {
	const { args, result } = props;
	const html = typeof args.html === "string" ? args.html : null;
	const form = useMemo((): HtmlForm | null => {
		if (html === null) return null;
		try {
			const parsed = parseHtmlForm(html);
			return parsed.fields.length > 0 || parsed.cards.length > 0 ? parsed : null;
		} catch {
			return null;
		}
	}, [html]);
	const details = detailsRecord(result);
	const answered = Array.isArray(details?.answers) && details.answers.length > 0;
	const data = useMemo(() => (answered && result ? answeredData(result) : null), [answered, result]);
	if (form === null || result?.isError === true || (answered && data === null)) return <UpstreamBody {...props} />;
	const notes = Array.isArray(details?.notes) ? details.notes.filter(isRecord) : [];
	return (
		<>
			<FormRecord form={form} data={data} />
			{notes.map((note, i) => (
				<Note key={i}>
					✎ {String(note.option ?? "")}
					{note.unchosen === true && " (not chosen)"}:{" "}
					<span style={{ whiteSpace: "pre-wrap" }}>{String(note.text ?? "")}</span>
				</Note>
			))}
			{details?.timedOut === true && <Note tone="warn">auto-selected after timeout — not a user choice</Note>}
			{result && !answered && <ResultText result={result} maxLines={10} />}
		</>
	);
}

askRenderer.Body = AskBody;
