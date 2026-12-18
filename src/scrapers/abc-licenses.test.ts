import assert from "node:assert/strict";
import { test } from "node:test";
import { freshReportDate } from "./abc-licenses.ts";

test("freshReportDate rejects a report over a week old", () => {
	const now = new Date("2026-12-18T14:00:00Z");
	assert.equal(
		freshReportDate("Report Date: Thursday, December 17, 2026", now),
		"2026-12-17",
	);
	assert.throws(
		() => freshReportDate("Report Date: Wednesday, August 12, 2026", now),
		/2026-08-12 is over 7 days old/,
	);
	assert.equal(freshReportDate("", now), null);
});
