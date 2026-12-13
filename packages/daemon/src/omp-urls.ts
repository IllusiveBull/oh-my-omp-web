/**
 * The file behind one of omp's own URLs (`local://x.md`, `agent://Id`, `skill://name`, …), located by omp's own URL
 * router with the context of one session, so omp-web resolves them exactly as the session's tools do. `artifact://N`
 * (omp before 19, which replaced it with `local://N.log`) is located here: old transcripts still link to it.
 * For Antigravity (`agy`) sessions, `local://` and `artifact://` resolve inside that session's brain directory
 * (`<brain>/<sessionId>`).
 * Only {@link LOCATABLE_URL_SCHEMES}: in-process state (`proc://`), remote resources and secrets (`vault://`) are refused.
 */
import { readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { loadSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { type FileLocation, LOCATABLE_URL_SCHEMES, type SessionInfo } from "@omp-web/protocol";
import { defaultAntigravityBrainDirs, findAntigravityBrainDir } from "./antigravity-sessions";
import { FileError, parseRelPath, resolveInside } from "./file-path";

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]+):\/\//;
const JSONL = ".jsonl";

/** Either an absolute path (the file's parent becomes its root) or an explicit `{ root, path }` pair. */
export type LocatedUrl = string | FileLocation;

export interface LocateUrlOptions {
	/** Custom Antigravity brain root (`--antigravity-session-dir`), when configured. */
	antigravitySessionDir?: string;
	/** Test override for Antigravity brain roots. */
	antigravityBrainDirs?: readonly string[];
}

/** The scheme of `url` when omp-web may locate it, else null. */
export function locatableScheme(url: string): string | null {
	const scheme = SCHEME.exec(url)?.[1]?.toLowerCase();
	return scheme !== undefined && LOCATABLE_URL_SCHEMES.includes(scheme) ? scheme : null;
}

/**
 * The session's artifacts directory (`local://` root for omp, `<brain>/<id>` for Antigravity), when it can be named.
 * May not exist on disk yet (e.g. a fresh session before its first artifact is written).
 */
export function sessionArtifactsDir(
	session: Pick<SessionInfo, "backend" | "file" | "sessionId">,
	options: LocateUrlOptions = {},
): string | undefined {
	if (session.backend === "antigravity") {
		const id = session.sessionId;
		if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) return undefined;
		const existing = findAntigravityBrainDir(id, {
			transcriptPath: session.file,
			sessionDir: options.antigravitySessionDir,
			brainDirs: options.antigravityBrainDirs,
		});
		if (existing) return existing;
		const root =
			options.antigravityBrainDirs?.[0] ?? options.antigravitySessionDir ?? defaultAntigravityBrainDirs()[0];
		return root ? join(root, id) : undefined;
	}
	const file = session.file;
	const artifactsDir = file?.endsWith(JSONL) ? file.slice(0, -JSONL.length) : null;
	if (artifactsDir === null) return undefined;
	return resolveLocalRoot({ getArtifactsDir: () => artifactsDir, getSessionId: () => session.sessionId });
}

/** omp < 19's `artifact://N`: the file `N.<anything>` in the session's own artifacts directory. */
async function locateArtifact(url: string, artifactsDir: string | null): Promise<string> {
	const id = /^artifact:\/\/(\d+)\/?$/i.exec(url)?.[1];
	if (id === undefined) throw new FileError("not_found", `${url}: artifact:// needs a numeric id`);
	if (artifactsDir === null) throw new FileError("not_found", `${url}: the session has no artifacts directory`);
	let names: string[];
	try {
		names = await readdir(artifactsDir);
	} catch {
		throw new FileError("not_found", `${url} has no file on this machine`);
	}
	const name = names.find(n => n.startsWith(`${id}.`));
	if (name === undefined) throw new FileError("not_found", `${url} has no file on this machine`);
	return join(artifactsDir, name);
}

/** Decodes percent-encoded segments of a `local://` or `artifact://` relative path without expanding slashes. */
function decodeUrlPath(raw: string): string {
	const trimmed = raw.replace(/^\/+|\/+$/g, "");
	if (trimmed === "") return "";
	return trimmed
		.split("/")
		.map(seg => {
			try {
				return decodeURIComponent(seg);
			} catch {
				return seg;
			}
		})
		.join("/");
}

/** Locates a `local://` or `artifact://` URL inside an Antigravity session's own brain directory. */
async function locateAntigravityUrl(
	url: string,
	scheme: string,
	session: Pick<SessionInfo, "file" | "sessionId">,
	options: LocateUrlOptions,
): Promise<FileLocation> {
	if (scheme !== "local" && scheme !== "artifact") {
		throw new FileError("not_found", `${url} is not available in Antigravity sessions`);
	}
	const brainDir = findAntigravityBrainDir(session.sessionId, {
		transcriptPath: session.file,
		sessionDir: options.antigravitySessionDir,
		brainDirs: options.antigravityBrainDirs,
	});
	if (!brainDir) {
		throw new FileError("not_found", `${url}: this session has no artifacts directory yet`);
	}
	const rawRel = url.slice(scheme.length + "://".length);
	const rel = decodeUrlPath(rawRel);
	if (rel === "") return { root: brainDir, path: "" };
	const segments = parseRelPath(rel);
	const realRoot = await realpath(brainDir).catch(() => {
		throw new FileError("not_found", `${url}: this session has no artifacts directory yet`);
	});
	const resolved = await resolveInside(realRoot, segments);
	return { root: realRoot, path: resolved.rel.join("/") };
}

/**
 * Absolute path (or `{ root, path }`) of the file or directory `url` names for `session`. Throws {@link FileError}
 * when there is none.
 */
export async function locateOmpUrl(
	url: string,
	session: Pick<SessionInfo, "backend" | "cwd" | "file" | "sessionId">,
	options: LocateUrlOptions = {},
): Promise<LocatedUrl> {
	const scheme = locatableScheme(url);
	if (scheme === null) throw new FileError("forbidden", `${url} is not a file omp-web can show`);
	if (session.backend === "antigravity") {
		return locateAntigravityUrl(url, scheme, session, options);
	}
	const file = session.file;
	// omp's SessionManager.getArtifactsDir(): the session file without `.jsonl`.
	const artifactsDir = file?.endsWith(JSONL) ? file.slice(0, -JSONL.length) : null;
	if (scheme === "artifact") return locateArtifact(url, artifactsDir);
	let located: string | null;
	try {
		// The omp process knows its loaded skills; out of process they are discovered for the session's directory, with
		// omp's default sources (the session's own skill settings are not read).
		const skills = scheme === "skill" ? (await loadSkills({ cwd: session.cwd })).skills : undefined;
		located = await InternalUrlRouter.instance().locate(url, {
			cwd: session.cwd,
			...(file === undefined ? {} : { sessionFile: file }),
			sessionId: session.sessionId,
			...(skills === undefined ? {} : { skills }),
			localProtocolOptions: { getArtifactsDir: () => artifactsDir, getSessionId: () => session.sessionId },
		});
	} catch (error) {
		throw new FileError("not_found", error instanceof Error ? error.message : String(error));
	}
	if (located === null) throw new FileError("not_found", `${url} has no file on this machine`);
	if (scheme === "local") {
		const localRoot = resolveLocalRoot({
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => session.sessionId,
		});
		const rel = relative(localRoot, located);
		if (rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel))) {
			return { root: localRoot, path: rel === "" ? "" : rel.split(sep).join("/") };
		}
	}
	return located;
}
