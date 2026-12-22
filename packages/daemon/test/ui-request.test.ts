import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mapUiRequest, resolveFormImages } from "../src/ui-request";

/** Minimal valid 1×1 PNG. */
const PNG_BYTES = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;

describe("mapUiRequest: form local images", () => {
	let dir = "";
	let externalDir = "";
	let relativeSrc = "";
	let absoluteSrc = "";
	let fileUrlSrc = "";
	let svgSrc = "";
	let unsafeSvgSrc = "";
	let textSrc = "";

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "omp-web-form-img-"));
		externalDir = mkdtempSync(join(tmpdir(), "omp-web-form-ext-"));
		mkdirSync(join(dir, "diagrams"), { recursive: true });
		relativeSrc = "diagrams/current.png";
		writeFileSync(join(dir, relativeSrc), PNG_BYTES);
		absoluteSrc = join(externalDir, "option-a.png");
		writeFileSync(absoluteSrc, PNG_BYTES);
		const fileUrlPath = join(externalDir, "option b.png");
		writeFileSync(fileUrlPath, PNG_BYTES);
		fileUrlSrc = pathToFileURL(fileUrlPath).href;
		svgSrc = "diagrams/arrow.svg";
		writeFileSync(join(dir, svgSrc), '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
		unsafeSvgSrc = "diagrams/bad.svg";
		writeFileSync(join(dir, unsafeSvgSrc), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
		textSrc = "diagrams/notes.txt";
		writeFileSync(join(dir, textSrc), "not an image");
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
		rmSync(externalDir, { recursive: true, force: true });
	});

	test("resolves relative, absolute, file:// and safe SVG sources into data URLs and ignores others", () => {
		const html = `<form>
			<img src="${relativeSrc}" alt="current">
			<img src="${relativeSrc}" alt="duplicate">
			<img src="${absoluteSrc}" alt="option A">
			<img src="${fileUrlSrc}" alt="option B">
			<img src="${svgSrc}" alt="svg">
			<img src="${unsafeSvgSrc}" alt="unsafe">
			<img src="${textSrc}" alt="not image">
			<img src="diagrams/missing.png" alt="missing">
			<img src="https://example.com/a.png" alt="web">
			<img src="data:image/png;base64,AA==" alt="inline">
			<img src="javascript:alert(1)" alt="js">
			<label><input type="radio" name="pick" value="a"> A</label>
		</form>`;
		const mapped = mapUiRequest({ type: "extension_ui_request", id: "f1", method: "form", html }, { cwd: dir });
		expect(mapped.kind).toBe("request");
		if (mapped.kind !== "request" || mapped.request.method !== "form") throw new Error("expected form request");

		const images = mapped.request.images;
		expect(images).toBeDefined();
		expect(Object.keys(images!).sort()).toEqual([relativeSrc, absoluteSrc, fileUrlSrc, svgSrc].sort());
		expect(images![relativeSrc]).toBe(PNG_DATA_URL);
		expect(images![absoluteSrc]).toBe(PNG_DATA_URL);
		expect(images![fileUrlSrc]).toBe(PNG_DATA_URL);

		const svgUrl = images![svgSrc]!;
		expect(svgUrl.startsWith("data:image/svg+xml;base64,")).toBe(true);
		const decodedSvg = Buffer.from(svgUrl.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8");
		expect(decodedSvg).toContain('xmlns="http://www.w3.org/2000/svg"');
		expect(decodedSvg).toContain('width="10" height="10"');
	});

	test("resolves local images inside booldeck cards", () => {
		const html = `<form><booldeck><card name="a"><img src="${relativeSrc}" alt="shot"><p>Ship?</p></card></booldeck></form>`;
		expect(resolveFormImages(html, dir)).toEqual({ [relativeSrc]: PNG_DATA_URL });
	});

	test("omits images when a form has no resolvable local images", () => {
		const html = '<form><img src="https://example.com/a.png" alt="web"><input name="x"></form>';
		const mapped = mapUiRequest({ type: "extension_ui_request", id: "f2", method: "form", html }, { cwd: dir });
		expect(mapped).toEqual({ kind: "request", request: { id: "f2", method: "form", html, timeout: undefined } });
	});

	test("skips local images that would exceed the wire budget", () => {
		const html = `<form><img src="${relativeSrc}" alt="first"><img src="${absoluteSrc}" alt="second"><input name="x"></form>`;
		const singleBudget = PNG_DATA_URL.length + Buffer.byteLength(relativeSrc, "utf8") + 32;
		const images = resolveFormImages(html, dir, singleBudget);
		expect(images).toEqual({ [relativeSrc]: PNG_DATA_URL });
	});
});
