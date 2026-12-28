import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decide, pendingEvents } from "../cym-review.ts";
import { openDb } from "../db/index.ts";
import {
	flyerEventToItem,
	newsletterParts,
	reconcile,
	relist,
	validateFlyerEvents,
} from "./cym-newsletter-mail.ts";

// The shape of a real Mailchimp issue, trimmed: flyers on mcusercontent.com,
// social icons elsewhere, a list-manage tracking pixel, and the unsubscribe
// link that carries the campaign id.
const HTML = `<html><body>
<img src="https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/aaaa-1111.png">
<img src="https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/bbbb-2222.png">
<img src="https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/aaaa-1111.png">
<img alt="Facebook" src="https://digitalasset.intuit.com/icons/facebook.png">
<img src="https://us.list-manage.com/track?e=x">
<a href="https://museum.us3.list-manage.com/unsubscribe?u=f8dbe2ab7ac053d83e0acad42&amp;id=list1&amp;t=b&amp;e=sub&amp;c=camp42">unsubscribe</a>
</body></html>`;

describe("newsletterParts", () => {
	test("keeps flyers only, in order, once; builds the archive link", () => {
		assert.deepEqual(newsletterParts(HTML), {
			flyers: [
				"https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/aaaa-1111.png",
				"https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/bbbb-2222.png",
			],
			archiveUrl:
				"https://us3.campaign-archive.com/?u=f8dbe2ab7ac053d83e0acad42&id=camp42",
		});
	});

	test("another Mailchimp account's flyers and archive are ignored", () => {
		assert.deepEqual(
			newsletterParts(
				'<img src="https://mcusercontent.com/abc123/images/aaaa-1111.png">' +
					'<a href="https://x.us3.list-manage.com/unsubscribe?u=abc123&amp;c=c1">x</a>',
			),
			{ flyers: [], archiveUrl: null },
		);
	});

	test("no unsubscribe link, no archive link", () => {
		assert.equal(newsletterParts("<img>").archiveUrl, null);
	});

	test("a protocol-relative or malformed unsubscribe link does not throw", () => {
		assert.equal(
			newsletterParts(
				'<a href="//museum.us3.list-manage.com/unsubscribe?u=f8dbe2ab7ac053d83e0acad42&amp;c=c1">x</a>',
			).archiveUrl,
			"https://us3.campaign-archive.com/?u=f8dbe2ab7ac053d83e0acad42&id=c1",
		);
		assert.equal(
			newsletterParts('<a href="http://[list-manage.com/unsubscribe">x</a>')
				.archiveUrl,
			null,
		);
	});
});

describe("validateFlyerEvents", () => {
	test("keeps well-formed events and drops misreads", () => {
		const { events, rejected, malformed } = validateFlyerEvents(
			{
				events: [
					{
						title: "Santa's Village",
						date: "2026-12-12",
						start: "09:00",
						end: "14:00",
						price: "FREE ADMISSION",
					},
					{ title: "Wrong year", date: "2025-12-12", start: null },
					{ title: "Bad time", date: "2026-12-12", start: "9am" },
					{ title: "", date: "2026-12-12" },
				],
			},
			"2026-12-01",
		);
		assert.deepEqual(events, [
			{
				title: "Santa's Village",
				date: "2026-12-12",
				start: "09:00",
				end: "14:00",
				price: "FREE ADMISSION",
				details: null,
				location: null,
			},
		]);
		assert.equal(rejected.length, 3);
		// The wrong year is a deliberate drop; the bad time and empty title are
		// misreads that send the flyer back for a retry.
		assert.equal(malformed, 2);
	});

	test("moves a yearless date the model put in the past year to the next one", () => {
		const read = (date: string, yearPrinted: unknown = false) =>
			validateFlyerEvents(
				{ events: [{ title: "5K", date, yearPrinted }] },
				"2026-12-27",
			);
		assert.equal(read("2026-03-06").events[0].date, "2027-03-06");
		// A year later is outside the window too: still a rejection.
		assert.equal(read("2026-08-06").rejected.length, 1);
		// A printed year is never changed, nor one the model did not vouch for.
		assert.equal(read("2026-03-06", true).rejected.length, 1);
		assert.equal(read("2026-03-06", null).rejected.length, 1);
		// In the window as read: left alone.
		assert.equal(read("2027-03-06").events[0].date, "2027-03-06");
	});

	test("rejects impossible dates and zero-pads times", () => {
		const { events, rejected } = validateFlyerEvents(
			{
				events: [
					{ title: "Leap", date: "2027-02-29", start: null },
					{ title: "Crafts", date: "2027-02-25", start: "9:00", end: "9:30" },
				],
			},
			"2027-02-20",
		);
		assert.equal(rejected.length, 1);
		assert.equal(events[0].start, "09:00");
		assert.equal(events[0].end, "09:30");
	});

	test("a non-string time is a misread, not an all-day event", () => {
		const { events, malformed } = validateFlyerEvents(
			{
				events: [
					{ title: "A", date: "2026-12-05", start: 900 },
					{ title: "B", date: "2026-12-05", start: "09:00", end: 1100 },
				],
			},
			"2026-12-01",
		);
		assert.deepEqual(events, []);
		assert.equal(malformed, 2);
	});

	test("a recent past session counts as a recap, a misread year does not", () => {
		const { events, rejected, malformed, recentPast } = validateFlyerEvents(
			{
				events: [
					{ title: "Recap", date: "2026-12-01" },
					{ title: "Wrong year", date: "2025-12-20" },
				],
			},
			"2026-12-11",
		);
		assert.deepEqual(events, []);
		assert.equal(rejected.length, 2);
		assert.equal(malformed, 0);
		assert.equal(recentPast, 1);
	});

	test("a reply without an events array is a rejection, not a crash", () => {
		const r = validateFlyerEvents("nope", "2026-12-01");
		assert.deepEqual(r.events, []);
		assert.equal(r.rejected.length, 1);
	});
});

describe("flyerEventToItem", () => {
	const opts = {
		sourceUrl:
			"https://us3.campaign-archive.com/?u=f8dbe2ab7ac053d83e0acad42&id=camp42",
		flyerUrl:
			"https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/aaaa-1111.png",
		subject: "Holiday fun",
		model: "vision-model",
	};

	test("timed event: LA time, held for approval", () => {
		const item = flyerEventToItem(
			{
				title: "Santa's Village",
				date: "2026-12-12",
				start: "09:00",
				end: "14:00",
				price: "FREE ADMISSION",
				details: null,
				location: null,
			},
			opts,
		);
		assert.equal(item.occurred_at, "2026-12-12T17:00:00.000Z");
		assert.equal(item.external_id, "2026-12-12-0900-santa-s-village");
		assert.equal(item.body, "Price: FREE ADMISSION");
		const meta = item.meta as Record<string, unknown>;
		assert.equal(meta.eventTimes, "9:00 AM - 2:00 PM");
		assert.equal(meta.review, "pending");
		assert.equal(meta.venue, "Chino Youth Museum");
	});

	test("a printed location other than the museum becomes the venue", () => {
		const item = flyerEventToItem(
			{
				title: "Story time",
				date: "2026-12-12",
				start: null,
				end: null,
				price: null,
				details: null,
				location: "Chino Branch Library",
			},
			opts,
		);
		assert.equal(
			(item.meta as Record<string, unknown>).venue,
			"Chino Branch Library",
		);
	});

	test("no printed time: no time label, not all day; LA midnight (PDT)", () => {
		const item = flyerEventToItem(
			{
				title: "Crafts",
				date: "2026-07-04",
				start: null,
				end: null,
				price: null,
				details: null,
				location: null,
			},
			opts,
		);
		assert.equal(item.occurred_at, "2026-07-04T07:00:00.000Z");
		const meta = item.meta as Record<string, unknown>;
		assert.equal(meta.allDay, undefined);
		assert.equal(meta.eventTimes, null);
		assert.equal(item.external_id, "2026-07-04-notime-crafts");
	});

	test("an end time without a start is kept as 'until'", () => {
		const item = flyerEventToItem(
			{
				title: "Crafts",
				date: "2026-07-04",
				start: null,
				end: "19:00",
				price: null,
				details: null,
				location: null,
			},
			opts,
		);
		assert.equal(
			(item.meta as Record<string, unknown>).eventTimes,
			"until 7:00 PM",
		);
	});

	test("a title ending 'at <place>' does not collide with a printed venue", () => {
		const base = {
			date: "2026-07-04",
			start: "10:00",
			end: null,
			price: null,
			details: null,
		};
		const a = flyerEventToItem(
			{ ...base, title: "Story Time at Chino Branch Library", location: null },
			opts,
		);
		const b = flyerEventToItem(
			{ ...base, title: "Story Time", location: "Chino Branch Library" },
			opts,
		);
		assert.notEqual(a.external_id, b.external_id);
	});

	const at = (date: string, start: string) =>
		flyerEventToItem(
			{
				title: "Holiday Crafts",
				date,
				start,
				end: null,
				price: null,
				details: null,
				location: null,
			},
			opts,
		);

	test("DST switch days resolve the offset at the real instant", () => {
		assert.equal(
			at("2026-03-08", "09:00").occurred_at,
			"2026-03-08T16:00:00.000Z",
		);
		assert.equal(
			at("2026-11-01", "09:00").occurred_at,
			"2026-11-01T17:00:00.000Z",
		);
	});

	test("two sessions of one program on one day keep separate ids", () => {
		assert.notEqual(
			at("2026-12-12", "10:00").external_id,
			at("2026-12-12", "14:00").external_id,
		);
	});

	test("one session at two venues keeps separate ids", () => {
		const atVenue = (location: string | null) =>
			flyerEventToItem(
				{
					title: "Holiday Crafts",
					date: "2026-12-12",
					start: "10:00",
					end: null,
					price: null,
					details: null,
					location,
				},
				opts,
			).external_id;
		assert.notEqual(atVenue(null), atVenue("Chino Branch Library"));
		assert.equal(atVenue(null), "2026-12-12-1000-holiday-crafts");
	});

	test("long titles sharing a prefix keep separate ids", () => {
		const prefix =
			"Winter Break Discovery Camp: Hands-On Science and Art Workshops - ";
		const id = (title: string) =>
			flyerEventToItem(
				{
					title,
					date: "2026-12-22",
					start: null,
					end: null,
					price: null,
					details: null,
					location: null,
				},
				opts,
			).external_id;
		assert.notEqual(
			id(`${prefix}Snow Globes`),
			id(`${prefix}Crystal Ornaments`),
		);
	});
});

describe("cym-review", () => {
	test("approve and reject take an event out of the queue", () => {
		const db = openDb(":memory:");
		const sourceId = db.upsertSource({
			key: "cym-newsletter-mail",
			name: "cym",
			base_url: "https://chinoyouthmuseum.com",
			method: "email",
		});
		const doc = db.insertDocument({
			source_id: sourceId,
			url: "https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/aaaa-1111.png",
			doc_type: "flyer",
			content_hash: "h",
			raw_path: "data/raw/h.png",
		});
		const ids = ["a", "b", "c"].map((external_id) => {
			const item = flyerEventToItem(
				{
					title: external_id,
					date: "2026-12-12",
					start: null,
					end: null,
					price: null,
					details: null,
					location: null,
				},
				{
					sourceUrl: "https://x.test",
					flyerUrl: "https://x.test/f.png",
					subject: "s",
					model: "m",
				},
			);
			return db.insertItem({ ...item, external_id, document_id: doc.id }).id;
		});
		assert.equal(pendingEvents(db).length, 3);
		assert.equal(decide(db, [ids[0]], "approved"), 1);
		assert.equal(decide(db, [ids[1], 9999], "rejected"), 1);
		assert.deepEqual(
			pendingEvents(db).map((p) => p.id),
			[ids[2]],
		);
		// Rejected stays rejected; an approved event can still be withdrawn.
		assert.equal(decide(db, [ids[1]], "approved"), 0);
		assert.equal(decide(db, [ids[0]], "rejected"), 1);
		assert.equal(decide(db, [ids[0]], "rejected"), 0);
	});

	test("newest newsletter wins: corrections replace, reprints keep the decision", () => {
		const db = openDb(":memory:");
		const sourceId = db.upsertSource({
			key: "cym-newsletter-mail",
			name: "cym",
			base_url: "https://chinoyouthmuseum.com",
			method: "email",
		});
		// Stores one flyer's sessions of an event the way ingestFlyer does.
		const store = (
			name: string,
			sent: string,
			starts: string[],
			date = "2026-12-12",
			price: string | null = null,
		) => {
			const url = `https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/${name}.png`;
			const doc = db.insertDocument({
				source_id: sourceId,
				url,
				doc_type: "flyer",
				content_hash: name,
				raw_path: `data/raw/${name}.png`,
			});
			const ids = starts.map(
				(start) =>
					db.insertItem({
						...flyerEventToItem(
							{
								title: "Holiday Crafts",
								date,
								start,
								end: null,
								price,
								details: null,
								location: null,
							},
							{ sourceUrl: url, flyerUrl: url, subject: "s", sent, model: "m" },
						),
						document_id: doc.id,
					}).id,
			);
			reconcile(db);
			return ids;
		};
		const review = (id: number) =>
			JSON.parse(
				(
					db.raw.prepare("SELECT meta FROM items WHERE id = ?").get(id) as {
						meta: string;
					}
				).meta,
			).review;
		const sent = (day: number) =>
			`2026-11-${String(day).padStart(2, "0")}T15:00:00.000Z`;

		const [nov] = store("nov", sent(1), ["10:00"]);
		assert.equal(decide(db, [nov], "approved"), 1);
		// Unchanged reprint: the new reading is live and keeps the approval.
		const [dec] = store("dec", sent(2), ["10:00"]);
		assert.deepEqual([review(nov), review(dec)], ["superseded", "approved"]);
		// Time corrected: back to pending.
		const [fix] = store("fix", sent(3), ["11:00"]);
		assert.deepEqual([review(dec), review(fix)], ["superseded", "pending"]);
		// An older issue read later never becomes live.
		const [old] = store("old", "2026-10-01T15:00:00.000Z", ["09:00"]);
		assert.equal(review(old), "superseded");
		assert.deepEqual(
			pendingEvents(db).map((p) => p.id),
			[fix],
		);

		// Two sessions on one flyer, approved, reprinted unchanged: both keep it.
		const two = store("two", sent(4), ["09:00", "14:00"]);
		assert.equal(decide(db, two, "approved"), 2);
		const again = store("again", sent(5), ["09:00", "14:00"]);
		assert.deepEqual(again.map(review), ["approved", "approved"]);
		assert.deepEqual([...two, fix].map(review), [
			"superseded",
			"superseded",
			"superseded",
		]);

		// Sessions on separate flyers of one issue are both live, and keep
		// their approval when a later issue reprints them on separate flyers.
		const [am] = store("am", sent(6), ["09:00"], "2026-12-19");
		const [pm] = store("pm", sent(6), ["14:00"], "2026-12-19");
		assert.deepEqual([review(am), review(pm)], ["pending", "pending"]);
		assert.equal(decide(db, [am, pm], "approved"), 2);
		const [am2] = store("am2", sent(7), ["09:00"], "2026-12-19");
		const [pm2] = store("pm2", sent(7), ["14:00"], "2026-12-19");
		assert.deepEqual([review(am2), review(pm2)], ["approved", "approved"]);

		// One session on two flyers of one issue: one live copy; approving it
		// carries to a later reprint.
		const [d1] = store("d1", sent(8), ["10:00"], "2026-12-26");
		const [d2] = store("d2", sent(8), ["10:00"], "2026-12-26");
		assert.deepEqual([review(d1), review(d2)], ["pending", "superseded"]);
		assert.equal(decide(db, [d1], "approved"), 1);
		const [d3] = store("d3", sent(9), ["10:00"], "2026-12-26");
		assert.equal(review(d3), "approved");

		// Withdrawing the approval applies to that content everywhere.
		assert.equal(decide(db, [d3], "rejected"), 1);
		assert.equal(review(d3), "rejected");
		// A repeated id is one event.
		const [x] = store("x", sent(9), ["16:00"], "2026-12-26");
		assert.equal(decide(db, [x, x], "approved"), 1);

		// One issue's flyers disagree about a session: the decided reading wins
		// whichever flyer is read first.
		for (const [date, first, second, expected] of [
			["2027-01-02", "$5", "Free", ["superseded", "approved"]],
			["2027-01-09", "Free", "$5", ["approved", "superseded"]],
		] as const) {
			const [ok] = store(`${date}-a`, sent(10), ["10:00"], date, "Free");
			decide(db, [ok], "approved");
			const [p1] = store(`${date}-b`, sent(11), ["10:00"], date, first);
			const [p2] = store(`${date}-c`, sent(11), ["10:00"], date, second);
			assert.deepEqual([review(p1), review(p2)], expected, date);
		}

		// A newer issue reuses the 9 AM flyer and moves 2 PM to 3 PM on a new
		// one: 9 AM stays approved without a reread, 3 PM goes to review.
		const flyer = (name: string) =>
			`https://mcusercontent.com/f8dbe2ab7ac053d83e0acad42/images/${name}.png`;
		const [r9] = store("r9", sent(12), ["09:00"], "2027-01-16");
		const [r14] = store("r14", sent(12), ["14:00"], "2027-01-16");
		decide(db, [r9, r14], "approved");
		relist(db, flyer("r9"), sent(13));
		const [r15] = store("r15", sent(13), ["15:00"], "2027-01-16");
		assert.deepEqual([r9, r14, r15].map(review), [
			"approved",
			"superseded",
			"pending",
		]);
	});
});
