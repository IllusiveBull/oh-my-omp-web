/**
 * Turns the path a tool card shows (home-shortened, relative, or absolute, POSIX or Windows, maybe with a `:line`
 * suffix) into a file of a registered worktree, so a click can open it in the Files view. Pure text work: nothing
 * here touches the file system, so the answer is only "this path lies inside that root".
 */
import { shortenPath } from "@oh-my-pi/collab-web/src/tool-render/util";
import { LOCATABLE_URL_SCHEMES, type MachineSummary } from "@omp-web/protocol";

export interface ToolPathContext {
	/** Every registered project root and worktree path of the session's machine. */
	roots: readonly string[];
	/** The session's working directory: relative paths are relative to it. */
	cwd: string;
	/** The worktree the session works in: wins when a `~` path fits several roots. */
	preferredRoot?: string;
}

export interface ResolvedToolPath {
	/** The registered root exactly as listed in the context. */
	root: string;
	/** Root-relative, `/`-separated. */
	path: string;
	line?: number;
}

/** The roots a machine's Files views accept: project roots and the worktrees of every project. */
export function rootsOfMachine(machine: MachineSummary | undefined): string[] {
	const roots = new Set<string>();
	for (const project of machine?.projects ?? []) {
		roots.add(project.root);
		for (const worktree of project.worktrees) roots.add(worktree.path);
	}
	return [...roots];
}

/** An absolute path taken apart: what it is rooted at (`/`, `C:`, `//server/share`) and its segments. */
interface Absolute {
	prefix: string;
	segs: string[];
	/** Windows paths compare without regard to case. */
	fold: boolean;
}

/** Top-level directories that macOS makes links into `/private`. */
const MAC_LINKS = new Set(["var", "tmp", "etc"]);
const DRIVE = /^([A-Za-z]):(?:[\\/]|$)/;
const SLASH_DRIVE = /^\/([A-Za-z]:[\\/])/;
const UNC = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]|$)/;

const stripDriveSlash = (text: string): string => (SLASH_DRIVE.test(text) ? text.slice(1) : text);
const isWindowsPath = (text: string): boolean => DRIVE.test(stripDriveSlash(text)) || UNC.test(text);
const isAbsolutePath = (text: string): boolean => text.startsWith("/") || isWindowsPath(text);

/**
 * Applies `parts` (a path's segments) to `base`: `.` and empty parts vanish, `..` removes the last segment. Null when a
 * `..` would climb above the root.
 */
function applySegments(base: readonly string[], parts: readonly string[]): string[] | null {
	const out = [...base];
	for (const part of parts) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (out.pop() === undefined) return null;
		} else out.push(part);
	}
	return out;
}

function parseAbsolute(text: string): Absolute | null {
	const normalized = stripDriveSlash(text);
	const drive = DRIVE.exec(normalized);
	if (drive) {
		const segs = applySegments([], normalized.slice(2).split(/[\\/]+/));
		return segs && { prefix: `${drive[1]!.toUpperCase()}:`, segs, fold: true };
	}
	const unc = UNC.exec(text);
	if (unc) {
		const segs = applySegments([], text.slice(unc[0].length).split(/[\\/]+/));
		return segs && { prefix: `//${unc[1]}/${unc[2]}`.toLowerCase(), segs, fold: true };
	}
	if (!text.startsWith("/")) return null;
	const segs = applySegments([], text.split("/"));
	return segs && { prefix: "/", segs, fold: false };
}

/** `path:12`, `path:12-20`, `path:12:5` → the path and its first line. */
function splitLineSuffix(text: string): { path: string; line?: number } {
	const match = /^(.+?):(\d+)(?:-\d+|:\d+)?$/s.exec(text);
	if (!match) return { path: text };
	const line = Number(match[2]);
	return line > 0 && Number.isSafeInteger(line) ? { path: match[1]!, line } : { path: match[1]! };
}

const same = (a: string, b: string, fold: boolean): boolean => (fold ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Whether `inner` is `outer` or lies below it (segment-wise: `/a/repo-x` is not inside `/a/repo`). */
function isInside(outer: Absolute, inner: Absolute): boolean {
	if (outer.fold !== inner.fold || !same(outer.prefix, inner.prefix, outer.fold)) return false;
	if (outer.segs.length > inner.segs.length) return false;
	return outer.segs.every((seg, i) => same(seg, inner.segs[i]!, outer.fold));
}

interface ParsedRoot {
	root: string;
	abs: Absolute;
	preferred: boolean;
}

/** `local://x.md`, `plan://…`, `proc://bg_1`, `https://…`: a URL, never a file. Two-letter minimum keeps `C://` a drive. */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:\/\//;

/**
 * The file `text` names, as a path inside one of the registered roots; null when it names something outside all of
 * them (or cannot be understood, or is a URL such as omp's `local://` / `plan://` / `proc://`), so the caller leaves it
 * alone. Where several roots contain it the innermost wins (a linked worktree inside the main checkout), the session's
 * own worktree breaking ties.
 */
export function resolveToolPath(text: string, ctx: ToolPathContext): ResolvedToolPath | null {
	const { path: raw, line } = splitLineSuffix(text.trim());
	if (raw === "" || URL_SCHEME.test(raw)) return null;

	const roots: ParsedRoot[] = [];
	for (const root of ctx.roots) {
		const abs = parseAbsolute(root);
		if (abs) roots.push({ root, abs, preferred: root === ctx.preferredRoot });
	}
	roots.sort((a, b) => Number(b.preferred) - Number(a.preferred));

	let hit: { root: ParsedRoot; segs: string[] } | null = null;
	if (raw === "~" || raw.startsWith("~/")) {
		// `~` is what the tool cards print for the home directory; a root matches when its own shortened form is a
		// prefix of the text. (Copied behaviour of upstream's `shortenPath`, which is what produced the text.)
		for (const candidate of roots) {
			const short = shortenPath(candidate.root.replace(/\/+$/, ""));
			if (!short.startsWith("~") || !(raw === short || raw.startsWith(`${short}/`))) continue;
			const segs = applySegments(candidate.abs.segs, raw.slice(short.length).split("/"));
			if (segs && isInside(candidate.abs, { ...candidate.abs, segs })) {
				if (!hit || candidate.abs.segs.length > hit.root.abs.segs.length) hit = { root: candidate, segs };
				if (candidate.preferred) break;
			}
		}
	} else {
		let abs: Absolute | null = null;
		if (isAbsolutePath(raw)) abs = parseAbsolute(raw);
		else {
			const base = parseAbsolute(ctx.cwd);
			if (base) {
				const segs = applySegments(base.segs, raw.split(isWindowsPath(ctx.cwd) ? /[\\/]+/ : "/"));
				abs = segs && { ...base, segs };
			}
		}
		if (!abs) return null;
		const find = (target: Absolute): void => {
			for (const candidate of roots) {
				if (!isInside(candidate.abs, target)) continue;
				if (!hit || candidate.abs.segs.length > hit.root.abs.segs.length)
					hit = { root: candidate, segs: target.segs };
			}
		};
		find(abs);
		// Roots are canonical (the daemon resolves symlinks); tools often print the path as the process was started with.
		// On macOS `/var`, `/tmp` and `/etc` are links into `/private`: tried only when the text itself fits no root.
		if (!hit && abs.prefix === "/" && MAC_LINKS.has(abs.segs[0] ?? ""))
			find({ ...abs, segs: ["private", ...abs.segs] });
	}
	if (!hit) return null;

	const resolved: ResolvedToolPath = { root: hit.root.root, path: hit.segs.slice(hit.root.abs.segs.length).join("/") };
	if (line !== undefined) resolved.line = line;
	return resolved;
}

/**
 * Resolves an absolute or `~/` path against a session's artifacts directory (`artifactsRoot`). Relative paths are never
 * resolved against the artifacts root (they belong to the session's `cwd`, not its artifacts directory).
 */
export function resolveArtifactPath(
	text: string,
	artifactsRoot: string | undefined,
): { path: string; line?: number } | null {
	if (!artifactsRoot) return null;
	const hit = resolveToolPath(text, { roots: [artifactsRoot], cwd: "", preferredRoot: artifactsRoot });
	if (!hit) return null;
	return hit.line === undefined ? { path: hit.path } : { path: hit.path, line: hit.line };
}

/** Encodes a root-relative artifact path into a `local://` URL for `files.locate`. */
export function artifactUrlForPath(path: string): string {
	if (path === "") return "local://";
	return `local://${path.split("/").map(encodeURIComponent).join("/")}`;
}

const FILE_SCHEME = /^file:\/\/(?:localhost)?(?=\/)/i;

/**
 * Rewrites Markdown link destinations using the `file://` scheme (as Antigravity emits for workspace files and session
 * artifacts) into root-anchored paths (`[a.md](file:///C:/x/a.md)` → `[a.md](/C:/x/a.md)`) so upstream's Markdown
 * renderer keeps them as `<a href>` tags instead of stripping `file:` as an unsafe scheme. Fenced code blocks, inline
 * code spans, and image links (`![...](file://...)`) are left untouched.
 */
export function rewriteFileLinks(text: string): string {
	if (!/file:\/\//i.test(text)) return text;
	let out = "";
	let i = 0;
	let lineStart = true;
	let fenceChar = "";
	let fenceLen = 0;

	while (i < text.length) {
		if (lineStart) {
			let j = i;
			let spaces = 0;
			while (j < text.length && text[j] === " " && spaces < 3) {
				j++;
				spaces++;
			}
			const ch = text[j];
			if (ch === "`" || ch === "~") {
				let k = j;
				while (k < text.length && text[k] === ch) k++;
				const run = k - j;
				if (fenceLen === 0 && run >= 3) {
					// Opening fence: backtick fences cannot contain backticks in the info string.
					const nl = text.indexOf("\n", k);
					const info = nl < 0 ? text.slice(k) : text.slice(k, nl);
					if (ch === "~" || !info.includes("`")) {
						fenceChar = ch;
						fenceLen = run;
						const end = nl < 0 ? text.length : nl + 1;
						out += text.slice(i, end);
						i = end;
						lineStart = true;
						continue;
					}
				} else if (fenceLen > 0 && ch === fenceChar && run >= fenceLen) {
					const nl = text.indexOf("\n", k);
					const rest = (nl < 0 ? text.slice(k) : text.slice(k, nl)).trim();
					if (rest === "") {
						fenceChar = "";
						fenceLen = 0;
						const end = nl < 0 ? text.length : nl + 1;
						out += text.slice(i, end);
						i = end;
						lineStart = true;
						continue;
					}
				}
			}
			if (fenceLen > 0) {
				const nl = text.indexOf("\n", i);
				const end = nl < 0 ? text.length : nl + 1;
				out += text.slice(i, end);
				i = end;
				lineStart = true;
				continue;
			}
		}

		const ch = text[i]!;
		if (ch === "\n") {
			out += ch;
			i++;
			lineStart = true;
			continue;
		}
		lineStart = false;

		if (ch === "\\") {
			out += text.slice(i, i + 2);
			i += Math.min(2, text.length - i);
			continue;
		}

		// Inline code span: skip until the matching run of backticks.
		if (ch === "`") {
			let run = 0;
			while (i + run < text.length && text[i + run] === "`") run++;
			let close = i + run;
			let found = -1;
			while (close < text.length) {
				if (text[close] === "`") {
					let c = 0;
					while (close + c < text.length && text[close + c] === "`") c++;
					if (c === run) {
						found = close + c;
						break;
					}
					close += c;
				} else {
					close++;
				}
			}
			if (found >= 0) {
				out += text.slice(i, found);
				i = found;
				continue;
			}
			out += text.slice(i, i + run);
			i += run;
			continue;
		}

		// Markdown link `[label](file:///...)` (not an image `![...]`).
		if (ch === "[" && (i === 0 || text[i - 1] !== "!")) {
			let p = i + 1;
			let depth = 1;
			let aborted = false;
			while (p < text.length && depth > 0) {
				const c = text[p]!;
				if (c === "\\") {
					p += 2;
					continue;
				}
				if (c === "`") {
					let run = 0;
					while (p + run < text.length && text[p + run] === "`") run++;
					let close = p + run;
					let matched = false;
					while (close < text.length) {
						if (text[close] === "`") {
							let n = 0;
							while (close + n < text.length && text[close + n] === "`") n++;
							if (n === run) {
								p = close + n;
								matched = true;
								break;
							}
							close += n;
						} else close++;
					}
					if (!matched) p += run;
					continue;
				}
				if (c === "\n" && text[p + 1] === "\n") {
					aborted = true;
					break;
				}
				if (c === "[") depth++;
				else if (c === "]") depth--;
				p++;
			}
			if (!aborted && depth === 0 && text[p] === "(") {
				let dest = p + 1;
				while (dest < text.length && (text[dest] === " " || text[dest] === "\t")) dest++;
				const angled = text[dest] === "<";
				if (angled) dest++;
				const match = FILE_SCHEME.exec(text.slice(dest));
				if (match) {
					out += text.slice(i, dest);
					i = dest + match[0].length;
					continue;
				}
			}
		}

		out += ch;
		i++;
	}
	return out;
}

// ---------------------------------------------------------------------------
// Path-like tokens of plain text output

const WHITESPACE = /\s/;

/** The whitespace-delimited word at `offset` (a caret position: it may sit just after the word); null between words. */
export function tokenAt(text: string, offset: number): string | null {
	let at = offset;
	if (at >= text.length || WHITESPACE.test(text[at]!)) at--;
	if (at < 0 || at >= text.length || WHITESPACE.test(text[at]!)) return null;
	let start = at;
	let end = at + 1;
	while (start > 0 && !WHITESPACE.test(text[start - 1]!)) start--;
	while (end < text.length && !WHITESPACE.test(text[end]!)) end++;
	return text.slice(start, end);
}

const EDGE_PUNCTUATION = /^[()[\]<>"',;]+|[()[\]<>"',;:]+$/g;

/**
 * A token of command or search output that may name a file: `src/a.ts`, `/abs/b.ts:12`, `a.ts:12:5`,
 * `src/a.ts:12:matching text` (grep). A bare word needs an extension and a line number to count; anything with a
 * separator or an absolute path counts as it is. URLs, options and glob or shell syntax never do.
 */
export function pathCandidate(token: string): { text: string; line?: number } | null {
	const stripped = token.replace(EDGE_PUNCTUATION, "");
	if (stripped === "" || stripped.includes("://") || /[*?|$={}`]/.test(stripped) || stripped.startsWith("-"))
		return null;
	const match = /^(.+?):(\d+)(?::\d+)?(?::.*)?$/s.exec(stripped);
	const path = match ? match[1]! : stripped;
	const line = match ? Number(match[2]) : undefined;
	const hasExtension = /\.[A-Za-z0-9]{1,10}$/.test(path.split(/[\\/]/).at(-1) ?? "");
	const looksLikePath = isAbsolutePath(path) || path.startsWith("~/") || /[\\/]/.test(path);
	if (!looksLikePath && !(hasExtension && line !== undefined)) return null;
	return line !== undefined && line > 0 ? { text: path, line } : { text: path };
}

/**
 * The file a Markdown link's `href` attribute names when it is a bare path (`target/a.png`, `./src/b.ts#L12`,
 * `/abs/c.md`): its percent-decoded path and the line of a `#L12` fragment. Null for anything with a scheme or host
 * (`https://…`, `mailto:`, `//host/…`) and for in-page `#…` anchors: those stay ordinary links.
 */
export function linkPathCandidate(href: string): { text: string; line?: number } | null {
	const trimmed = href.trim();
	if (
		trimmed === "" ||
		trimmed.startsWith("#") ||
		trimmed.startsWith("//") ||
		/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)
	)
		return null;
	const fragment = /#L(\d+)(?:-L?\d+)?$/.exec(trimmed);
	const bare = trimmed.replace(/[?#].*$/s, "");
	let text: string;
	try {
		text = decodeURI(bare);
	} catch {
		text = bare;
	}
	if (text === "") return null;
	const line = fragment ? Number(fragment[1]) : 0;
	return line > 0 && Number.isSafeInteger(line) ? { text, line } : { text };
}

/**
 * The file an `<img src>` of rendered Markdown names (`shot.png`, `C:/tmp/a.png`, `/abs/b.png`, `file:///c.png`):
 * percent-decoded (marked encodes a Windows path's backslashes as `%5C`), `file:` URLs as they are (the daemon reads
 * them). Null for URLs the browser loads itself (`https:`, `data:`, `blob:`, `//host/…`).
 */
export function imageSrcPath(src: string): string | null {
	const trimmed = src.trim();
	if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) return null;
	if (/^file:/i.test(trimmed)) return trimmed;
	let path: string;
	try {
		path = decodeURI(trimmed);
	} catch {
		path = trimmed;
	}
	return isWindowsPath(path) || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path) ? path : null;
}

/** `local://x.md`, `agent://Id`, `artifact://3:12-40`, then an optional read selector (`:12`, `:12-40`, `:raw`, …). */
const OMP_URL = /^([A-Za-z][A-Za-z0-9+.-]+):\/\/([^\s:]*)(?::(\S*))?$/;

/**
 * One of omp's own URLs whose file the daemon can locate (see `LOCATABLE_URL_SCHEMES`), with the first line its read
 * selector names; null for anything else, `proc://` and web URLs included.
 */
export function ompUrlCandidate(token: string): { url: string; line?: number } | null {
	const match = OMP_URL.exec(token.replace(EDGE_PUNCTUATION, ""));
	if (!match || !LOCATABLE_URL_SCHEMES.includes(match[1]!.toLowerCase())) return null;
	const url = `${match[1]}://${match[2]}`;
	const line = Number(/^(\d+)/.exec(match[3] ?? "")?.[1]);
	return line > 0 ? { url, line } : { url };
}

// ---------------------------------------------------------------------------
// Where an edit landed

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function noteEdit(into: Map<string, number>, details: Record<string, unknown>, ctx: ToolPathContext): void {
	const { path, firstChangedLine } = details;
	if (typeof path !== "string" || typeof firstChangedLine !== "number" || !Number.isSafeInteger(firstChangedLine))
		return;
	if (firstChangedLine < 1) return;
	const hit = resolveToolPath(path, ctx);
	if (hit) into.set(editKey(hit.root, hit.path), firstChangedLine);
}

/** Key of {@link editedLines}. */
export const editKey = (root: string, path: string): string => `${root}\0${path}`;

/**
 * The first changed line of the newest successful edit of each file in `entries` (a session's committed entries), by
 * {@link editKey}. An edit card's header names the file but not the line (upstream prints the line only inside the opened
 * card), so this is where a click on that header finds out where the edit landed. A card that is not the file's newest
 * edit therefore opens at the newest edit's line: a heuristic, stated where it is used.
 */
export function editedLines(entries: readonly unknown[], ctx: ToolPathContext): Map<string, number> {
	const lines = new Map<string, number>();
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
		const { role, isError, details } = entry.message;
		if (role !== "toolResult" || isError === true || !isRecord(details)) continue;
		noteEdit(lines, details, ctx);
		if (Array.isArray(details.perFileResults)) {
			for (const file of details.perFileResults)
				if (isRecord(file) && file.isError !== true) noteEdit(lines, file, ctx);
		}
	}
	return lines;
}

/**
 * The files one successful tool result says it changed, in order: an edit's `path` or `perFileResults`, a write's
 * `resolvedPath`, and any tool's `changes` (the files a bash run or eval cell changed, drawn as edit/write cards).
 * Other tools' `path` fields (a read's `resolvedPath`, ast_edit's paths relative to its search base) are not changes.
 */
function changedPaths(toolName: unknown, details: Record<string, unknown>): string[] {
	const paths: string[] = [];
	if (toolName === "edit") {
		if (typeof details.path === "string") paths.push(details.path);
		if (Array.isArray(details.perFileResults)) {
			for (const file of details.perFileResults)
				if (isRecord(file) && file.isError !== true && typeof file.path === "string") paths.push(file.path);
		}
	} else if (toolName === "write") {
		if (typeof details.resolvedPath === "string" && details.touchesNoFiles !== true) paths.push(details.resolvedPath);
	}
	if (Array.isArray(details.changes)) {
		for (const change of details.changes)
			if (isRecord(change) && isRecord(change.args) && typeof change.args.path === "string")
				paths.push(change.args.path);
	}
	return paths;
}

/**
 * The last file the newest file-changing tool result in `entries` changed (as the tool printed it: absolute, or
 * relative to the session's cwd); null when no result changed a file. Where the agent works now, which is not the
 * session's cwd when it moved to another worktree.
 */
export function latestChangedPath(entries: readonly unknown[]): string | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
		const { role, isError, toolName, details } = entry.message;
		if (role !== "toolResult" || isError === true || !isRecord(details)) continue;
		const paths = changedPaths(toolName, details);
		if (paths.length > 0) return paths[paths.length - 1]!;
	}
	return null;
}

const ARTIFACT_WRITE_TOOLS = new Set([
	"write",
	"edit",
	"write_file",
	"edit_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
	"apply_patch",
]);

function isArtifactTarget(path: string, artifactsRoot: string | undefined): boolean {
	if (/^(?:local|artifact):\/\//i.test(path)) return true;
	return resolveArtifactPath(path, artifactsRoot) !== null;
}

function callPathOf(args: Record<string, unknown>): string | undefined {
	for (const key of ["path", "Path", "file_path", "AbsolutePath", "TargetFile"]) {
		const value = args[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

/**
 * A stable marker for the newest successful artifact write/edit in `entries` (a session's committed entries), or null
 * when none wrote an artifact. Used to light a dot on the Files button and Artifacts tab until the user opens Artifacts.
 */
export function latestArtifactMark(entries: readonly unknown[], artifactsRoot: string | undefined): string | null {
	const failedIds = new Set<string>();
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
		const { role, isError, toolCallId } = entry.message;
		if (role === "toolResult" && isError === true && typeof toolCallId === "string" && toolCallId) {
			failedIds.add(toolCallId);
		}
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
		const entryId = typeof entry.id === "string" && entry.id ? entry.id : String(i);
		const { role, isError, toolName, details, content } = entry.message;
		if (role === "toolResult" && isError !== true && isRecord(details)) {
			for (const path of changedPaths(toolName, details)) {
				if (isArtifactTarget(path, artifactsRoot)) return `${entryId}:${path}`;
			}
			continue;
		}
		if (role === "assistant" && Array.isArray(content)) {
			for (let j = content.length - 1; j >= 0; j--) {
				const block = content[j];
				if (!isRecord(block) || block.type !== "toolCall") continue;
				const callId = typeof block.id === "string" && block.id ? block.id : String(j);
				if (failedIds.has(callId)) continue;
				const name = typeof block.name === "string" ? block.name : "";
				if (!ARTIFACT_WRITE_TOOLS.has(name) || !isRecord(block.arguments)) continue;
				const hasMeta = isRecord(block.arguments.ArtifactMetadata);
				const path = callPathOf(block.arguments);
				if (hasMeta || (path !== undefined && isArtifactTarget(path, artifactsRoot))) {
					return `${entryId}:${callId}`;
				}
			}
		}
	}
	return null;
}
