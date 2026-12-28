import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { openDb } from "../db/index.ts";
import { SCRAPERS } from "../scrapers/registry.ts";
import {
	checkBriefDatabase,
	checkBriefHttp,
	checkDegradedSources,
	expectedBriefSlug,
	staleHealthText,
	verifyBriefHealth,
} from "./brief-health.ts";
import { PAUSED_SOURCES } from "./source-health.ts";

describe("expectedBriefSlug", () => {
	test("names today's brief by the LA calendar day, not the UTC day", () => {
		// 08:00 PDT on Aug 18 is already Aug 19 in UTC by evening standards —
		// the watchdog must still expect the Aug 18 brief.
		assert.equal(
			expectedBriefSlug(new Date("2026-08-18T15:00:00.000Z")),
			"2026-08-18-daily-brief",
		);
		// 11 PM PDT Aug 18 = Aug 19 UTC: still the Aug 18 brief.
		assert.equal(
			expectedBriefSlug(new Date("2026-08-19T06:00:00.000Z")),
			"2026-08-18-daily-brief",
		);
	});
});

describe("staleHealthText", () => {
	const built = [
		"ok",
		"built=2026-08-18T13:00:00.000Z",
		"posts=10",
		"latest_post=2026-08-17",
		"latest_brief=2026-08-17",
		"pipeline=fresh",
		"",
	].join("\n");

	test("flips fresh to stale and touches nothing else", () => {
		const flipped = staleHealthText(built);
		assert.ok(flipped);
		assert.match(flipped, /^ok\n/);
		assert.match(flipped, /pipeline=stale/);
		assert.doesNotMatch(flipped, /pipeline=fresh/);
		assert.equal(flipped.split("\n").length, built.split("\n").length);
	});

	test("nothing to write when the marker is already stale or absent", () => {
		assert.equal(staleHealthText(built.replace("fresh", "stale")), null);
		assert.equal(staleHealthText("ok\nbuilt=whenever\n"), null);
	});
});

describe("checkBriefDatabase", () => {
	const NOW = new Date("2026-08-18T15:00:00.000Z");

	test("passes when today's brief exists with published status", () => {
		const db = openDb(":memory:");
		db.raw
			.prepare(
				`INSERT INTO posts (slug, post_type, tier, status, file_path, created_at)
         VALUES ('2026-08-18-daily-brief', 'daily-brief', 'A', 'published', 'content/published/2026-08-18-daily-brief.md', '2026-08-18T13:00:00.000Z')`,
			)
			.run();

		const res = checkBriefDatabase(db, NOW);
		assert.equal(res.ok, true);
		assert.equal(res.status, "published");
		assert.equal(res.slug, "2026-08-18-daily-brief");
	});

	test("fails when post is absent or not published", () => {
		const db = openDb(":memory:");
		const resAbsent = checkBriefDatabase(db, NOW);
		assert.equal(resAbsent.ok, false);
		assert.equal(resAbsent.status, "absent");

		db.raw
			.prepare(
				`INSERT INTO posts (slug, post_type, tier, status, file_path, created_at)
         VALUES ('2026-08-18-daily-brief', 'daily-brief', 'A', 'queued', 'content/queued/2026-08-18-daily-brief.md', '2026-08-18T13:00:00.000Z')`,
			)
			.run();
		const resQueued = checkBriefDatabase(db, NOW);
		assert.equal(resQueued.ok, false);
		assert.equal(resQueued.status, "queued");
	});
});

describe("checkBriefHttp", () => {
	test("passes when HTTP 200 response contains brief markup", async () => {
		const mockFetch = (async () =>
			new Response(
				"<html><head><title>Daily Brief — August 18, 2026</title></head><body><h1>Daily Brief</h1></body></html>",
				{ status: 200 },
			)) as unknown as typeof fetch;

		const res = await checkBriefHttp("2026-08-18", {
			baseUrl: "http://example.test",
			fetchFn: mockFetch,
		});
		assert.equal(res.ok, true);
		assert.equal(res.status, 200);
	});

	test("fails when HTTP endpoint returns 404 or 500", async () => {
		const mockFetch404 = (async () =>
			new Response("Not found", { status: 404 })) as unknown as typeof fetch;
		const res404 = await checkBriefHttp("2026-08-18", {
			baseUrl: "http://example.test",
			fetchFn: mockFetch404,
		});
		assert.equal(res404.ok, false);
		assert.equal(res404.status, 404);

		const mockFetch500 = (async () =>
			new Response("Server Error", { status: 500 })) as unknown as typeof fetch;
		const res500 = await checkBriefHttp("2026-08-18", {
			baseUrl: "http://example.test",
			fetchFn: mockFetch500,
		});
		assert.equal(res500.ok, false);
		assert.equal(res500.status, 500);
	});

	test("fails on network failure or timeout", async () => {
		const mockFetchThrow = (async () => {
			throw new Error("Connection timed out after 10000ms");
		}) as unknown as typeof fetch;

		const res = await checkBriefHttp("2026-08-18", {
			baseUrl: "http://example.test",
			fetchFn: mockFetchThrow,
		});
		assert.equal(res.ok, false);
		assert.match(res.error ?? "", /Connection timed out/);
	});

	test("fails when HTTP 200 response is missing brief content markers", async () => {
		const mockFetchEmpty = (async () =>
			new Response("<html><body>Placeholder page</body></html>", {
				status: 200,
			})) as unknown as typeof fetch;

		const res = await checkBriefHttp("2026-08-18", {
			baseUrl: "http://example.test",
			fetchFn: mockFetchEmpty,
		});
		assert.equal(res.ok, false);
		assert.match(res.error ?? "", /missing brief content markers/);
	});
});

describe("checkDegradedSources", () => {
	function insertRun(
		db: ReturnType<typeof openDb>,
		sourceKey: string,
		status: "success" | "failure",
		itemsCount: number,
		finishedAt = "2026-08-17T06:00:00.000Z",
	) {
		// scrape_runs.source_key is a foreign key, and only the ToS-registry
		// sources are seeded on open. Everything else needs its parent row.
		db.raw
			.prepare(
				`INSERT OR IGNORE INTO sources (key, name, base_url, method)
         VALUES (?, ?, 'https://example.test', 'html')`,
			)
			.run(sourceKey, sourceKey);
		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, documents_count, items_count)
         VALUES (?, '2026-08-17T05:50:00.000Z', ?, ?, ?, ?)`,
			)
			.run(sourceKey, finishedAt, status, itemsCount, itemsCount);
	}

	test("3 consecutive failures is degraded", () => {
		const db = openDb(":memory:");
		insertRun(db, "champion-news", "failure", 0);
		insertRun(db, "champion-news", "failure", 0);
		insertRun(db, "champion-news", "failure", 0);

		const [res] = checkDegradedSources(db, ["champion-news"]);
		assert.equal(res.degraded, true);
		assert.match(res.reason, /all failed/);
		assert.equal(res.runs.length, 3);
	});

	test("3 consecutive successes with 0 items is degraded", () => {
		const db = openDb(":memory:");
		insertRun(db, "dailybulletin-news", "success", 0);
		insertRun(db, "dailybulletin-news", "success", 0);
		insertRun(db, "dailybulletin-news", "success", 0);

		const [res] = checkDegradedSources(db, ["dailybulletin-news"]);
		assert.equal(res.degraded, true);
		assert.match(res.reason, /0 items/);
	});

	test("mixed statuses (2 failures + 1 success) is not degraded", () => {
		const db = openDb(":memory:");
		insertRun(db, "champion-news", "failure", 0);
		insertRun(db, "champion-news", "failure", 0);
		insertRun(db, "champion-news", "success", 3);

		const [res] = checkDegradedSources(db, ["champion-news"]);
		assert.equal(res.degraded, false);
	});

	test("only 2 runs recorded is not degraded (insufficient evidence)", () => {
		const db = openDb(":memory:");
		insertRun(db, "champion-news", "failure", 0);
		insertRun(db, "champion-news", "failure", 0);

		const [res] = checkDegradedSources(db, ["champion-news"]);
		assert.equal(res.degraded, false);
		assert.match(res.reason, /insufficient evidence/);
		assert.equal(res.runs.length, 2);
	});

	test("3 successes with items is not degraded", () => {
		const db = openDb(":memory:");
		insertRun(db, "champion-news", "success", 4);
		insertRun(db, "champion-news", "success", 2);
		insertRun(db, "champion-news", "success", 1);

		const [res] = checkDegradedSources(db, ["champion-news"]);
		assert.equal(res.degraded, false);
	});

	test("defaults to every registered source, not just the press outlets", () => {
		const db = openDb(":memory:");
		const results = checkDegradedSources(db);
		assert.deepEqual(
			results.map((r) => r.sourceKey).sort(),
			Object.keys(SCRAPERS).sort(),
		);
		// The source whose six-day outage no watchdog could see, because nothing
		// was looking at it.
		assert.ok(results.some((r) => r.sourceKey === "chinohills-swagit"));
		assert.ok(results.every((r) => r.degraded === false));
	});

	test("a transcript source with 3 clean 0-item runs is degraded", () => {
		const db = openDb(":memory:");
		insertRun(db, "chinohills-swagit", "success", 0);
		insertRun(db, "chinohills-swagit", "success", 0);
		insertRun(db, "chinohills-swagit", "success", 0);

		const [res] = checkDegradedSources(db, ["chinohills-swagit"]);
		assert.equal(res.degraded, true);
		assert.match(res.reason, /0 items/);
	});

	test("a source not declared in QUIET_IS_HEALTHY must produce items", () => {
		const db = openDb(":memory:");
		insertRun(db, "not-a-registered-source", "success", 0);
		insertRun(db, "not-a-registered-source", "success", 0);
		insertRun(db, "not-a-registered-source", "success", 0);

		const [res] = checkDegradedSources(db, ["not-a-registered-source"]);
		assert.equal(res.degraded, true);
	});

	test("a quiet-is-healthy source with 3 clean 0-item runs is not degraded", () => {
		const db = openDb(":memory:");
		insertRun(db, "quest-news", "success", 0);
		insertRun(db, "quest-news", "success", 0);
		insertRun(db, "quest-news", "success", 0);

		const [res] = checkDegradedSources(db, ["quest-news"]);
		assert.equal(res.degraded, false);
		// The declared reason travels with the verdict, so an operator reading the
		// watchdog output does not have to go looking for why it was excused.
		assert.match(res.reason, /dormant between issues/);
	});

	test("champion-news with 3 clean 0-item runs is still degraded (no flag)", () => {
		const db = openDb(":memory:");
		insertRun(db, "champion-news", "success", 0);
		insertRun(db, "champion-news", "success", 0);
		insertRun(db, "champion-news", "success", 0);

		const [res] = checkDegradedSources(db, ["champion-news"]);
		assert.equal(res.degraded, true);
		assert.match(res.reason, /0 items/);
	});

	function insertRunAt(
		db: ReturnType<typeof openDb>,
		sourceKey: string,
		status: "success" | "failure",
		startedAt: string,
		errorMessage: string | null = null,
	) {
		db.raw
			.prepare(
				`INSERT OR IGNORE INTO sources (key, name, base_url, method)
         VALUES (?, ?, 'https://example.test', 'html')`,
			)
			.run(sourceKey, sourceKey);
		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, error_message, items_count)
         VALUES (?, ?, ?, ?, ?, 5)`,
			)
			.run(sourceKey, startedAt, startedAt, status, errorMessage);
	}

	test("a source held by the registry is not degraded: that decision is made", () => {
		const db = openDb(":memory:");
		for (let i = 0; i < 3; i++)
			insertRunAt(
				db,
				"nbc4-news",
				"failure",
				`2026-09-2${i}T12:00:00.000Z`,
				"Scraper held: ToS hold active (terms_hash_drift)",
			);
		const [res] = checkDegradedSources(db, ["nbc4-news"]);
		assert.equal(res.degraded, false);
		assert.match(res.reason, /held for ToS review/);
	});

	test("a drift hold on an enabled source is degraded: nobody has answered it yet", () => {
		const db = openDb(":memory:");
		for (let i = 0; i < 3; i++)
			insertRunAt(
				db,
				"dailybulletin-news",
				"failure",
				`2026-09-2${i}T12:00:00.000Z`,
				"Scraper held: ToS hold active (terms_hash_drift)",
			);
		const [res] = checkDegradedSources(db, ["dailybulletin-news"]);
		assert.equal(res.degraded, true);
	});

	test("a paused source is not degraded however its runs go", () => {
		const db = openDb(":memory:");
		for (let i = 0; i < 3; i++) insertRun(db, "chino-legistar", "failure", 0);

		const [res] = checkDegradedSources(db, ["chino-legistar"]);
		assert.equal(res.degraded, false);
		assert.match(res.reason, /^paused: /);
	});

	test("a dated pause ends on its own", (t) => {
		const key = "planesoffame-events";
		const saved = PAUSED_SOURCES[key];
		PAUSED_SOURCES[key] = { reason: "Test.", until: "2027-01-28" };
		t.after(() => {
			if (saved) PAUSED_SOURCES[key] = saved;
			else delete PAUSED_SOURCES[key];
		});
		const db = openDb(":memory:");
		for (let i = 0; i < 3; i++) insertRun(db, key, "failure", 0);

		const at = (iso: string) =>
			checkDegradedSources(db, [key], new Date(iso))[0].degraded;
		assert.equal(at("2027-01-27T23:59:00.000Z"), false);
		assert.equal(at("2027-01-28T00:00:00.000Z"), true);
	});

	test("a manual-pull source failing on its timer is healthy until the pull is overdue", () => {
		const db = openDb(":memory:");
		insertRunAt(db, "chinohills-swagit", "success", "2026-09-18T20:00:00.000Z");
		for (let i = 0; i < 3; i++)
			insertRunAt(
				db,
				"chinohills-swagit",
				"failure",
				`2026-09-2${i}T14:00:00.000Z`,
			);

		const within = new Date("2026-09-25T12:00:00.000Z");
		const [ok] = checkDegradedSources(db, ["chinohills-swagit"], within);
		assert.equal(ok.degraded, false);

		const overdue = new Date("2026-09-27T12:00:00.000Z");
		const [late] = checkDegradedSources(db, ["chinohills-swagit"], overdue);
		assert.equal(late.degraded, true);
		assert.match(late.reason, /pull is overdue/);
	});

	test("a manual-pull source with no failures still goes overdue", () => {
		// No timer runs these, so the only runs on record are past successful
		// pulls. A missed pull has to raise the alarm without any failure.
		const db = openDb(":memory:");
		for (let i = 0; i < 3; i++)
			insertRunAt(
				db,
				"chinohills-swagit",
				"success",
				`2026-09-1${i}T20:00:00.000Z`,
			);

		const within = new Date("2026-09-15T12:00:00.000Z");
		const [ok] = checkDegradedSources(db, ["chinohills-swagit"], within);
		assert.equal(ok.degraded, false);

		const overdue = new Date("2026-09-27T12:00:00.000Z");
		const [late] = checkDegradedSources(db, ["chinohills-swagit"], overdue);
		assert.equal(late.degraded, true);
		assert.match(late.reason, /pull is overdue/);
	});

	test("a quiet-is-healthy source with 3 failures is still degraded", () => {
		const db = openDb(":memory:");
		insertRun(db, "breeze-news", "failure", 0);
		insertRun(db, "breeze-news", "failure", 0);
		insertRun(db, "breeze-news", "failure", 0);

		const [res] = checkDegradedSources(db, ["breeze-news"]);
		assert.equal(res.degraded, true);
		assert.match(res.reason, /all failed/);
	});
});

describe("verifyBriefHealth", () => {
	const NOW = new Date("2026-08-18T15:00:00.000Z");

	function createDb(withPublished = true) {
		const db = openDb(":memory:");
		if (withPublished) {
			db.raw
				.prepare(
					`INSERT INTO posts (slug, post_type, tier, status, file_path, created_at)
           VALUES ('2026-08-18-daily-brief', 'daily-brief', 'A', 'published', 'content/published/2026-08-18-daily-brief.md', '2026-08-18T13:00:00.000Z')`,
				)
				.run();
		}
		return db;
	}

	test("healthy when DB post is published and HTTP endpoint returns 200 with content", async () => {
		const db = createDb(true);
		const mockFetch = (async () =>
			new Response("<h1>Daily Brief — 2026-08-18</h1>", {
				status: 200,
			})) as unknown as typeof fetch;

		const res = await verifyBriefHealth(db, NOW, {
			baseUrl: "http://example.test",
			fetchFn: mockFetch,
		});
		assert.equal(res.healthy, true);
		assert.equal(res.dbOk, true);
		assert.equal(res.httpOk, true);
		assert.equal(res.error, undefined);
	});

	test("unhealthy when DB post is published but HTTP returns 404 or 500", async () => {
		const db = createDb(true);
		const mockFetch = (async () =>
			new Response("Not found", { status: 404 })) as unknown as typeof fetch;

		const res = await verifyBriefHealth(db, NOW, {
			baseUrl: "http://example.test",
			fetchFn: mockFetch,
		});
		assert.equal(res.healthy, false);
		assert.equal(res.dbOk, true);
		assert.equal(res.httpOk, false);
		assert.match(res.error ?? "", /http delivery check failed/);
	});

	test("unhealthy when DB post is published but HTTP times out", async () => {
		const db = createDb(true);
		const mockFetch = (async () => {
			throw new Error("timeout");
		}) as unknown as typeof fetch;

		const res = await verifyBriefHealth(db, NOW, {
			baseUrl: "http://example.test",
			fetchFn: mockFetch,
		});
		assert.equal(res.healthy, false);
		assert.equal(res.dbOk, true);
		assert.equal(res.httpOk, false);
	});

	test("unhealthy when DB post is missing even if HTTP returns 200", async () => {
		const db = createDb(false);
		const mockFetch = (async () =>
			new Response("<h1>Daily Brief — 2026-08-18</h1>", {
				status: 200,
			})) as unknown as typeof fetch;

		const res = await verifyBriefHealth(db, NOW, {
			baseUrl: "http://example.test",
			fetchFn: mockFetch,
		});
		assert.equal(res.healthy, false);
		assert.equal(res.dbOk, false);
		assert.equal(res.httpOk, true);
		assert.match(res.error ?? "", /database check failed/);
	});
});
