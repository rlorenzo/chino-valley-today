import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { selectElectionResults } from "../pipeline/daily-brief.ts";
import type { ItemRow } from "../tiera/queries.ts";
import { fakeScraperContext } from "./__fixtures__/fake-context.ts";
import rovResults, { parseRovResults } from "./rov-results.ts";

const html = readFileSync(
	join(import.meta.dirname, "__fixtures__/rov-enr.html"),
	"utf8",
);

test("parseRovResults keeps only our contests, most votes first", () => {
	const results = parseRovResults(html);
	assert.ok(results);
	assert.equal(results.electionDate, "2026-11-03");
	assert.equal(results.report, "website update of 11/25/2026 6:02:33 PM");
	assert.equal(results.status, "Certified Final Results");
	assert.deepEqual(
		results.contests.map((c) => c.name),
		[
			"City of Chino Member, City Council District 3",
			"City of Chino Hills MEASURE J",
		],
	);
	assert.deepEqual(results.contests[1].choices, [
		{ name: "YES", votes: 13947, percent: "50.21%" },
		{ name: "NO", votes: 13832, percent: "49.79%" },
	]);
});

test("parseRovResults refuses a page it does not recognize", () => {
	assert.equal(parseRovResults("<html><title>Oops</title></html>"), null);
});

test("parseRovResults refuses a contest with no vote rows", () => {
	const noRows = html.replace(/<tbody>[\s\S]*?<\/tbody>/g, "<tbody></tbody>");
	assert.equal(parseRovResults(noRows), null);
});

test("parseRovResults refuses an unreadable vote count", () => {
	assert.equal(parseRovResults(html.replace("13,947", "n/a")), null);
});

test("run stores what the brief and results page read", async () => {
	const url =
		"https://www.livevoterturnout.com/ENR/sanbernardinocaenr/3/en/Index_3.html";
	const { ctx, items } = fakeScraperContext({ [url]: html });
	await rovResults.run(ctx);

	const measure = items.find((i) => i.title?.endsWith("MEASURE J"));
	assert.equal(items.length, 2);
	assert.equal(measure?.item_type, "election_result");
	assert.equal(
		measure?.external_id,
		"2026-11-03:City of Chino Hills MEASURE J",
	);
	assert.equal(measure?.occurred_at, "2026-11-03T00:00:00.000Z");
	assert.equal(measure?.body, "YES 13,947 (50.21%), NO 13,832 (49.79%)");
	assert.deepEqual(measure?.meta, {
		report: "website update of 11/25/2026 6:02:33 PM",
		status: "Certified Final Results",
		choices: [
			{ name: "YES", votes: 13947, percent: "50.21%" },
			{ name: "NO", votes: 13832, percent: "49.79%" },
		],
	});
});

test("selectElectionResults stops at the certification deadline", () => {
	const item = {
		title: "x",
		occurred_at: "2026-11-03T00:00:00.000Z",
	} as ItemRow;
	assert.equal(
		selectElectionResults([item], new Date("2026-11-06T14:00:00Z")).length,
		1,
	);
	assert.equal(
		selectElectionResults([item], new Date("2026-12-04T00:00:00Z")).length,
		0,
	);
	assert.equal(
		selectElectionResults([item], new Date("2026-11-02T00:00:00Z")).length,
		0,
	);
});
