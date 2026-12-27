import assert from "node:assert/strict";
import { test } from "node:test";
import { stripRenderNoise } from "./sbsheriff-news.ts";

const page = (
	id: string,
	mobile: string,
	ver: string,
	at: string,
	li: string,
) =>
	Buffer.from(`<link href="/common.min.css?ver=${ver}" />
<body class="tribe-no-js${mobile} reduced">
<ul class='sub-menu collapse' id='nav-group-${id}'></ul>
<ul class="wp-block-list"><li><strong>${li}:</strong> On Sunday</li></ul>
<!--
Served from: wp.sbcounty.gov @ ${at} by W3 Total Cache
-->`);

const A = page("6b256ed676686", "", "1795275484", "2026-12-18 09:35:18", "702");

test("stripRenderNoise makes two renders of one page identical", () => {
	const b = page(
		"6b257d872c10e",
		" bolt-is-mobile",
		"1797383731",
		"2026-12-18 10:37:59",
		"702",
	);
	assert.notDeepEqual(A, b);
	assert.deepEqual(stripRenderNoise(A), stripRenderNoise(b));
});

test("stripRenderNoise keeps a changed release distinct", () => {
	const b = page(
		"6b256ed676686",
		"",
		"1795275484",
		"2026-12-18 09:35:18",
		"703",
	);
	assert.notDeepEqual(stripRenderNoise(A), stripRenderNoise(b));
	assert.match(stripRenderNoise(b).toString(), /<strong>703:<\/strong>/);
});

test("stripRenderNoise keeps each submenu toggle paired with its own menu", () => {
	const html =
		"<b data-bs-target='#nav-group-6b2a'></b><ul id='nav-group-6b2a'></ul>" +
		"<b data-bs-target='#nav-group-6b2f'></b><ul id='nav-group-6b2f'></ul>";
	assert.equal(
		stripRenderNoise(Buffer.from(html)).toString(),
		"<b data-bs-target='#nav-group-1'></b><ul id='nav-group-1'></ul>" +
			"<b data-bs-target='#nav-group-2'></b><ul id='nav-group-2'></ul>",
	);
});
