/**
 * Local images in assistant Markdown. `![Day](C:/shots/day.png)` renders as `<img src="C:/shots/day.png">`, which the
 * browser cannot load: the file is on the session's machine, not behind the web app's origin. Upstream's `Markdown`
 * offers no image hook, so, like tool-links.ts, this works on its markup: a MutationObserver finds those `<img>`s in
 * the transcript, the session's machine sends the file (`files.image`, resolved as the session's tools resolve paths)
 * and the image shows it through an object URL. Only attributes of the `<img>` change; no node is added or moved.
 */
import { type RefObject, useEffect } from "react";
import { type FilesTransport, FilesApi } from "../lib/files-data";
import { fetchMessageImage } from "../lib/files-image";
import { imageSrcPath } from "../lib/files-links";

/** The `src` Markdown gave a local image; set once the image is taken over, so it is handled only once. */
const LOCAL_SRC = "data-local-src";
const SELECTOR = ".tr-md img[src]";
const ELEMENT_NODE = 1;

type Loaded = { url: string } | { error: string };

/** Shows the local images of the Markdown in `container` (a transcript of session `sessionId` on `machine`). */
export function useMarkdownImages(
	ref: RefObject<HTMLElement | null>,
	transport: FilesTransport,
	machine: string,
	sessionId: string,
): void {
	useEffect(() => {
		const container = ref.current;
		if (!container) return;
		const api = new FilesApi(transport, machine, "");
		// One load per path: a streaming message rebuilds its `<img>`s, and the same image may appear again.
		const loads = new Map<string, Promise<Loaded>>();
		const urls: string[] = [];
		let closed = false;

		const load = (path: string): Promise<Loaded> => {
			let pending = loads.get(path);
			if (!pending) {
				pending = fetchMessageImage(api, sessionId, path, () => closed).then(result => {
					if (!result.ok) return { error: "cancelled" in result ? "cancelled" : result.message };
					if (closed) return { error: "cancelled" };
					const url = URL.createObjectURL(result.blob);
					urls.push(url);
					return { url };
				});
				loads.set(path, pending);
			}
			return pending;
		};

		const take = (img: HTMLImageElement): void => {
			if (img.hasAttribute(LOCAL_SRC)) return;
			const src = img.getAttribute("src") ?? "";
			const path = imageSrcPath(src);
			if (path === null) return;
			img.setAttribute(LOCAL_SRC, src);
			// Until the bytes arrive the alt text shows, not a broken image loaded from the web app's origin.
			img.removeAttribute("src");
			void load(path).then(loaded => {
				if (closed) return;
				if ("url" in loaded) img.setAttribute("src", loaded.url);
				else img.setAttribute("title", `Cannot show ${path}: ${loaded.error}`);
			});
		};
		const scan = (root: Element): void => {
			if (root instanceof HTMLImageElement && root.matches(SELECTOR)) take(root);
			for (const img of Array.from(root.querySelectorAll<HTMLImageElement>(SELECTOR))) take(img);
		};

		const observer =
			typeof MutationObserver === "function"
				? new MutationObserver(records => {
						for (const record of records) {
							for (const added of Array.from(record.addedNodes)) {
								if (added.nodeType === ELEMENT_NODE) scan(added as Element);
							}
						}
					})
				: null;
		observer?.observe(container, { childList: true, subtree: true });
		scan(container);

		return () => {
			closed = true;
			observer?.disconnect();
			api.close();
			for (const url of urls) URL.revokeObjectURL(url);
			// Back to Markdown's own `src`, for the next run (another session) to take over.
			for (const img of Array.from(container.querySelectorAll(`img[${LOCAL_SRC}]`))) {
				img.setAttribute("src", img.getAttribute(LOCAL_SRC)!);
				img.removeAttribute(LOCAL_SRC);
				img.removeAttribute("title");
			}
		};
	}, [ref, transport, machine, sessionId]);
}
