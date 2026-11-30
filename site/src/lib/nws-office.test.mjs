// Run: node --test site/src/lib/nws-office.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { markdownToHtml } from "satteri";
import { nwsOfficePlugin } from "./nws-office.mjs";

const html = (md) =>
	markdownToHtml(md, { hastPlugins: [nwsOfficePlugin] }).html;

test("wraps the office name in prose, keeps the headline verbatim", () => {
	const out = html(
		"**Active alert:** Flood Watch until Dec 1 by NWS San Diego CA ([NWS](https://x.test/))",
	);
	assert.match(
		out,
		/by <button type="button" class="nws-office">NWS San Diego CA<span class="nws-office__note" role="tooltip">/,
	);
	assert.match(out, /<\/button> \(<a href/);
});

test("leaves link text alone so a tap still follows the link", () => {
	const out = html("[Wind Advisory by NWS San Diego CA](https://x.test/)");
	assert.doesNotMatch(out, /nws-office/);
});
