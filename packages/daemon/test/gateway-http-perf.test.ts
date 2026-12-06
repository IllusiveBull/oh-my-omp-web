import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, utimesSync, writeFileSync } from "node:fs";
import { brotliCompressSync } from "node:zlib";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { Harness, SELF, makeRepo } from "./gateway-harness";

let repo: string;
let h: Harness;

beforeAll(async () => {
	repo = await makeRepo();
});
afterAll(() => rmSync(dirname(repo), { recursive: true, force: true }));
beforeEach(async () => {
	h = await Harness.start({ repo });
});
afterEach(async () => {
	await h.stop();
});

const LARGE_JS = `console.log(${JSON.stringify("hello world ".repeat(400))});\n`;

describe("gateway HTTP asset compression and caching", () => {
	test("compresses text assets with br or gzip, respects q=0, sets immutable cache on hashed chunks, and answers 304 on ETag match", async () => {
		writeFileSync(join(h.webDir, "chunk-abc12345.js"), LARGE_JS);
		const cookie = await h.login();

		const brRes = await fetch(`${h.http}/chunk-abc12345.js`, {
			headers: { cookie, "accept-encoding": "gzip, br" },
		});
		expect(brRes.status).toBe(200);
		expect(brRes.headers.get("content-encoding")).toBe("br");
		expect(brRes.headers.get("vary")).toContain("Accept-Encoding");
		expect(brRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
		const etag = brRes.headers.get("etag");
		expect(etag).toBeTruthy();
		expect(await brRes.text()).toBe(LARGE_JS);

		const gzRes = await fetch(`${h.http}/chunk-abc12345.js`, {
			headers: { cookie, "accept-encoding": "br;q=0, gzip" },
		});
		expect(gzRes.status).toBe(200);
		expect(gzRes.headers.get("content-encoding")).toBe("gzip");
		expect(await gzRes.text()).toBe(LARGE_JS);

		const plainRes = await fetch(`${h.http}/chunk-abc12345.js`, {
			headers: { cookie, "accept-encoding": "identity" },
		});
		expect(plainRes.status).toBe(200);
		expect(plainRes.headers.get("content-encoding")).toBeNull();
		expect(await plainRes.text()).toBe(LARGE_JS);

		const notModified = await fetch(`${h.http}/chunk-abc12345.js`, {
			headers: { cookie, "if-none-match": etag! },
		});
		expect(notModified.status).toBe(304);
		expect(await notModified.text()).toBe("");
	});

	test("sends the web build's own compressed file when one sits next to the asset, unless it is older than the asset", async () => {
		const cookie = await h.login();
		const get = async (name: string): Promise<Response> =>
			fetch(`${h.http}/${name}`, { headers: { cookie, "accept-encoding": "br" } });

		const built = join(h.webDir, "chunk-built1234.js");
		writeFileSync(built, LARGE_JS);
		writeFileSync(`${built}.br`, brotliCompressSync("// compressed by the build\n"));
		const res = await get("chunk-built1234.js");
		expect(res.headers.get("content-encoding")).toBe("br");
		expect(await res.text()).toBe("// compressed by the build\n");

		const stale = join(h.webDir, "chunk-stale1234.js");
		writeFileSync(`${stale}.br`, brotliCompressSync("// left over from another build\n"));
		utimesSync(`${stale}.br`, new Date(1_000_000), new Date(1_000_000));
		writeFileSync(stale, LARGE_JS);
		const fresh = await get("chunk-stale1234.js");
		expect(fresh.headers.get("content-encoding")).toBe("br");
		expect(await fresh.text()).toBe(LARGE_JS);
	});

	test("marks HTML shells no-cache, login page no-store, and skips compression for tiny files and PNGs", async () => {
		writeFileSync(join(h.webDir, "icon-192.png"), Buffer.alloc(2048, 0x89));
		const cookie = await h.login();

		const shell = await fetch(`${h.http}/`, { headers: { cookie, "accept-encoding": "br, gzip" } });
		expect(shell.status).toBe(200);
		expect(shell.headers.get("cache-control")).toBe("no-cache");
		expect(shell.headers.get("etag")).toBeTruthy();
		// Fixture index.html is tiny (<512 bytes), so it stays uncompressed.
		expect(shell.headers.get("content-encoding")).toBeNull();

		const png = await fetch(`${h.http}/icon-192.png`, { headers: { "accept-encoding": "br, gzip" } });
		expect(png.status).toBe(200);
		expect(png.headers.get("content-encoding")).toBeNull();
		expect(png.headers.get("cache-control")).toBe("public, max-age=3600");

		const login = await fetch(`${h.http}/login/`, { headers: { "accept-encoding": "br, gzip" } });
		expect(login.status).toBe(200);
		expect(login.headers.get("cache-control")).toBe("no-store");
	});
});

describe("gateway WebSocket permessage-deflate", () => {
	test("negotiates permessage-deflate and compresses large outbound frames on the wire", async () => {
		// Seed a big session list so the initial `sessions` frame exceeds WS_COMPRESS_MIN_BYTES.
		const many = Array.from({ length: 40 }, (_, i) => ({
			id: `sess-${i}`,
			sessionId: `sess-${i}`,
			access: "free" as const,
			cwd: `/work/project/feature-branch-${i}`,
			title: `Long session title repeated text ${i} ${"abc ".repeat(10)}`,
			preview: `First prompt preview ${"hello world ".repeat(12)}`,
			phase: "stored" as const,
			createdAt: 1_700_000_000_000 + i,
			modifiedAt: 1_700_000_000_000 + i,
			files: 1,
			aliases: [],
		}));
		const rawJsonSize = JSON.stringify(many).length;
		h.gateway.sessionsReported(SELF, many);
		const cookie = await h.login();

		const { headers, payloadBytes } = await new Promise<{ headers: string; payloadBytes: number }>(
			(resolve, reject) => {
				const sock = connect(h.port, "127.0.0.1", () => {
					sock.write(
						"GET /ws HTTP/1.1\r\n" +
							`Host: 127.0.0.1:${h.port}\r\n` +
							`Cookie: ${cookie}\r\n` +
							"Upgrade: websocket\r\n" +
							"Connection: Upgrade\r\n" +
							"Sec-WebSocket-Version: 13\r\n" +
							"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
							"Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\r\n",
					);
				});
				let buf = Buffer.alloc(0);
				let headerText = "";
				let timer: ReturnType<typeof setTimeout> | null = null;
				sock.on("data", chunk => {
					const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
					buf = Buffer.concat([buf, bytes]);
					if (!headerText) {
						const end = buf.indexOf("\r\n\r\n");
						if (end >= 0) {
							headerText = buf.subarray(0, end).toString("utf8");
							buf = buf.subarray(end + 4);
						}
					}
					if (headerText) {
						clearTimeout(timer ?? undefined);
						timer = setTimeout(() => {
							sock.destroy();
							resolve({ headers: headerText, payloadBytes: buf.length });
						}, 120);
					}
				});
				sock.on("error", reject);
			},
		);

		expect(headers.toLowerCase()).toContain("sec-websocket-extensions: permessage-deflate");
		// Raw sessions JSON alone is > 10 KB; compressed wire bytes across all initial frames should be far smaller.
		expect(rawJsonSize).toBeGreaterThan(10_000);
		expect(payloadBytes).toBeLessThan(rawJsonSize / 3);
	});
});
