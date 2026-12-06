import { expect, test } from "bun:test";
import { katexLoaded, renderToString } from "../src/lib/katex-lazy";

test("a formula is a self-typesetting placeholder holding its source until KaTeX arrived, then KaTeX's own output", async () => {
	const options = { displayMode: true, output: "mathml" as const, throwOnError: false };
	const before = renderToString('a < b & "c"', options);
	expect(before).toBe(
		'<omp-math data-options="{&quot;displayMode&quot;:true,&quot;output&quot;:&quot;mathml&quot;,&quot;throwOnError&quot;:false}">' +
			"a &lt; b &amp; &quot;c&quot;</omp-math>",
	);
	await katexLoaded();
	const after = renderToString("x^2", options);
	expect(after).toStartWith("<span");
	expect(after).toContain("<math");
	expect(after).not.toContain("omp-math");
});
