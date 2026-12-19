import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../db/index.ts";
import {
	assembleBundle,
	listRecapTargets,
	redactStreetAddresses,
	renderBundleForPrompt,
} from "./bundle.ts";

const PORTAL =
	"https://publicportal.chinohills.org/WebLink/Browse.aspx?startid=66925";

test("Chino Hills minutes join the recap bundle, even with no agenda or transcript", () => {
	const db = openDb(":memory:");
	db.raw.exec(`
		INSERT OR IGNORE INTO sources (key, name, base_url, method)
		  VALUES ('chinohills-minutes', 'Chino Hills minutes', '${PORTAL}', 'pdf');
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 1, id, '${PORTAL}', 'minutes', '2026-08-11', '2026-09-26', 'abc123', 'x'
		  FROM sources WHERE key = 'chinohills-minutes';
		INSERT INTO items (document_id, source_url, item_type, external_id, title, body, meta, occurred_at)
		  VALUES (1, '${PORTAL}', 'agenda_item', 'city-council-2026-08-11-1',
		    'CONSENT CALENDAR', 'Motion carried 5-0.',
		    '{"body":"City Council","record":"minutes"}', '2026-08-11');
	`);

	const bundle = assembleBundle(db, "chinohills-swagit", "2026-08-11");
	assert.ok(bundle);
	assert.equal(bundle.bodyName, "Chino Hills City Council");
	assert.equal(bundle.minutesItems.length, 1);
	assert.deepEqual(bundle.allowedUrls, [PORTAL]);
	assert.match(bundle.inputCorpus, /Motion carried 5-0\./);
	assert.match(
		renderBundleForPrompt(bundle),
		/## Minutes[^\n]*\n- CONSENT CALENDAR\n {2}source: \S+\n {2}detail: Motion carried 5-0\./,
	);

	const [target] = listRecapTargets(db);
	assert.equal(target.targetKey, "chinohills-swagit:2026-08-11");
	assert.equal(target.counts.minutesItems, 1);
});

test("closed-session case captions never reach the prompt or the gate corpus", () => {
	const db = openDb(":memory:");
	db.raw.exec(`
		INSERT OR IGNORE INTO sources (key, name, base_url, method)
		  VALUES ('chino-legistar', 'Chino Legistar', 'https://chino.legistar.com', 'api');
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 1, id, 'https://chino.legistar.com/m', 'agenda', '2026-10-06', '2026-10-07', 'h', 'x'
		  FROM sources WHERE key = 'chino-legistar';
		INSERT INTO items (document_id, source_url, item_type, external_id, title, body, meta, occurred_at)
		  VALUES (1, 'https://chino.legistar.com/i1', 'agenda_item', 'a1',
		    'CONFERENCE WITH LEGAL COUNSEL',
		    'Name of case: Jane Roe and John Roe v. Estate of Sam Doe, City of Chino; No. CIV 1',
		    '{}', '2026-10-06');
	`);
	const bundle = assembleBundle(db, "chino-legistar", "2026-10-06");
	assert.ok(bundle);
	assert.doesNotMatch(renderBundleForPrompt(bundle), /Roe|Doe/);
	assert.doesNotMatch(bundle.inputCorpus, /Roe|Doe/);
	assert.match(renderBundleForPrompt(bundle), /Name of case: \[withheld/);
});

test("transcript addresses are removed unless the agenda or minutes carry them", () => {
	assert.equal(
		redactStreetAddresses("i live at 12345 n pine tree ave. and oppose it"),
		"i live at [address removed] and oppose it",
	);
	assert.equal(
		redactStreetAddresses("I'm at 4410 Riverside Drive, Chino"),
		"I'm at [address removed], Chino",
	);
	assert.equal(
		redactStreetAddresses(
			"the project at 13250 central ave and my home at 5521 walnut ave",
			"Site plan for 13250 Central Avenue",
		),
		"the project at 13250 central ave and my home at [address removed]",
	);
	// Only real addresses in the agenda allowlist: "2026 Chino City Council"
	// or "Resolution 5521\nWalnut ..." must not shield a home address.
	assert.equal(
		redactStreetAddresses(
			"i live at 2026 chino ave and 5521 walnut ave",
			"2026 Chino City Council\nResolution 5521\nWalnut Avenue repaving",
		),
		"i live at [address removed] and [address removed]",
	);
	for (const keep of [
		"Pine Avenue and Main Street",
		"at least 72,800 square feet",
		"in 2026 the council voted 5-0",
	])
		assert.equal(redactStreetAddresses(keep), keep);

	const db = openDb(":memory:");
	db.raw.exec(`
		INSERT OR IGNORE INTO sources (key, name, base_url, method)
		  VALUES ('chino-youtube-captions', 'Chino captions', 'https://youtube.com', 'api'),
		         ('chino-legistar', 'Chino Legistar', 'https://chino.legistar.com', 'api');
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 1, id, 'https://youtube.com/v', 'transcript', '2026-12-15', '2026-12-16', 't', 'x'
		  FROM sources WHERE key = 'chino-youtube-captions';
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 2, id, 'https://chino.legistar.com/m', 'agenda', '2026-12-15', '2026-12-16', 'a', 'y'
		  FROM sources WHERE key = 'chino-legistar';
		INSERT INTO items (document_id, source_url, item_type, external_id, title, body, meta, occurred_at)
		  VALUES (1, 'https://youtube.com/v?t=60', 'transcript_segment', 't1', NULL,
		    'i live at 5521 walnut ave; the site is 13250 central ave', '{}', '2026-12-15'),
		         (2, 'https://chino.legistar.com/i1', 'agenda_item', 'a1', 'Site plan',
		    'Project at 13250 Central Avenue', '{}', '2026-12-15');
	`);
	const bundle = assembleBundle(db, "chino-legistar", "2026-12-15");
	assert.ok(bundle);
	assert.doesNotMatch(bundle.inputCorpus, /5521/);
	assert.match(bundle.inputCorpus, /13250 Central Avenue/);
	assert.match(bundle.inputCorpus, /site is 13250 central ave/);
});

test("hand-saved Chino agendas and minutes join the Chino recap bundle", () => {
	const CAL = "https://chino.legistar.com/Calendar.aspx";
	const db = openDb(":memory:");
	db.raw.exec(`
		INSERT OR IGNORE INTO sources (key, name, base_url, method)
		  VALUES ('chino-legistar-drop', 'Chino drop', 'https://chino.legistar.com', 'pdf');
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 1, id, '${CAL}', 'agenda', '2026-12-01', '2026-12-11', 'a', 'x'
		  FROM sources WHERE key = 'chino-legistar-drop';
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 2, id, '${CAL}', 'minutes', '2026-12-01', '2026-12-11', 'm', 'y'
		  FROM sources WHERE key = 'chino-legistar-drop';
		INSERT INTO items (document_id, source_url, item_type, external_id, title, body, meta, occurred_at)
		  VALUES (1, '${CAL}', 'agenda_item', 'city-council-2026-12-01-agenda-1',
		    'Warrants', 'Approve expenses.', '{"eventBodyName":"City Council"}', '2026-12-01'),
		         (2, '${CAL}', 'minutes_item', 'city-council-2026-12-01-minutes-1',
		    'Warrants', 'Approved 5-0.', '{"eventBodyName":"City Council"}', '2026-12-01');
	`);

	const bundle = assembleBundle(db, "chino-legistar", "2026-12-01");
	assert.ok(bundle);
	assert.equal(bundle.bodyName, "Chino City Council");
	assert.equal(bundle.agendaItems.length, 1);
	assert.equal(bundle.minutesItems.length, 1);
	assert.deepEqual(bundle.allowedUrls, [CAL]);

	const [target] = listRecapTargets(db);
	assert.equal(target.targetKey, "chino-legistar:2026-12-01");
	assert.equal(target.counts.minutesItems, 1);

	// Once the API has the same meeting, its agenda wins and the drop's is not
	// added on top.
	db.raw.exec(`
		INSERT OR IGNORE INTO sources (key, name, base_url, method)
		  VALUES ('chino-legistar', 'Chino Legistar', 'https://webapi.legistar.com', 'api');
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 3, id, '${CAL}', 'agenda', '2026-12-01', '2026-12-11', 'api', 'z'
		  FROM sources WHERE key = 'chino-legistar';
		INSERT INTO items (document_id, source_url, item_type, external_id, title, body, meta, occurred_at)
		  VALUES (3, '${CAL}', 'agenda_item', 'api-1', 'Warrants (API)', 'Approve.',
		    '{"eventBodyName":"City Council"}', '2026-12-01');
	`);
	const both = assembleBundle(db, "chino-legistar", "2026-12-01");
	assert.deepEqual(
		both?.agendaItems.map((i) => i.title),
		["Warrants (API)"],
	);
});

test("one body's hand-saved minutes never join another body's same-day agenda", () => {
	const CAL = "https://chino.legistar.com/Calendar.aspx";
	const db = openDb(":memory:");
	db.raw.exec(`
		INSERT OR IGNORE INTO sources (key, name, base_url, method) VALUES
		  ('chino-legistar-drop', 'Chino drop', 'https://chino.legistar.com', 'pdf'),
		  ('chino-legistar', 'Chino Legistar', 'https://webapi.legistar.com', 'api');
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 1, id, '${CAL}', 'minutes', '2026-12-01', '2026-12-11', 'm', 'y'
		  FROM sources WHERE key = 'chino-legistar-drop';
		INSERT INTO documents (id, source_id, url, doc_type, meeting_date, fetched_at, content_hash, raw_path)
		  SELECT 2, id, '${CAL}', 'agenda', '2026-12-01', '2026-12-11', 'a', 'z'
		  FROM sources WHERE key = 'chino-legistar';
		INSERT INTO items (document_id, source_url, item_type, external_id, title, body, meta, occurred_at) VALUES
		  (1, '${CAL}', 'minutes_item', 'pc-1', 'Variance', 'Approved 4-1.',
		    '{"eventBodyName":"Planning Commission"}', '2026-12-01'),
		  (2, '${CAL}', 'agenda_item', 'api-1', 'Warrants', 'Approve.',
		    '{"eventBodyName":"City Council"}', '2026-12-01');
	`);
	const bundle = assembleBundle(db, "chino-legistar", "2026-12-01");
	assert.equal(bundle?.bodyName, "Chino City Council");
	assert.equal(bundle?.minutesItems.length, 0);
});
