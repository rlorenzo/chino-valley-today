import assert from "node:assert/strict";
import { test } from "node:test";
import { bodiesMatch } from "./meeting-body.ts";

test("bodiesMatch: & and 'and' name the same body", () => {
	assert.ok(
		bodiesMatch(
			"Parks & Recreation Commission",
			"Parks and Recreation Commission",
		),
	);
	assert.ok(bodiesMatch("City Council Regular", "City Council"));
	assert.ok(
		!bodiesMatch("Planning Commission", "Parks and Recreation Commission"),
	);
});
