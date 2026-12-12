import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { type Db, openDb } from "../db/index.ts";
import { ROOT } from "../store.ts";
import type { ItemRow } from "../tiera/queries.ts";
import { alertPostSlug, alertPostSlugHash } from "../tiera/util.ts";
import {
	assembleBrief,
	assertPrerequisitesFresh,
	BLOCKING_PREREQUISITE_SOURCES,
	type BriefInputs,
	briefAttributionsFromFile,
	buildDailyBrief,
	type CityForecast,
	checkHeadlinesFreshness,
	DAILY_BRIEF_PREREQUISITE_SOURCES,
	decodeEntities,
	dropAlertPostsShownAsActive,
	groupHolidayClosures,
	HEADLINES_SOURCES,
	holidayClosureName,
	isLaWednesday,
	jaccardSimilarity,
	laTimeOf,
	OPTIONAL_PREREQUISITE_SOURCES,
	PREREQUISITE_LABEL,
	PREREQUISITE_SECTIONS,
	postTitleFromFile,
	renderWeatherLine,
	selectActiveAlerts,
	selectFireSafety,
	selectFreshLicenseEvents,
	selectHeadlinesElsewhere,
	selectNewRecordPosts,
	selectTodayEvents,
	selectTodayMeetings,
	selectUpcomingEvents,
	selectWeather,
	titleTokens,
	weatherGlyph,
} from "./daily-brief.ts";
import { type NewPost, type PostRow, renderPostFile } from "./posts.ts";
import { archiveUrl } from "./site-url.ts";

// 6:05 AM PDT, Monday 2026-08-17 — the timer's real run window.
const NOW = new Date("2026-08-17T13:05:00.000Z");
// 6:05 AM PDT, Wednesday 2026-08-19.
const WEDNESDAY = new Date("2026-08-19T13:05:00.000Z");

let seq = 0;
function item(over: Partial<ItemRow>): ItemRow {
	seq++;
	return {
		id: seq,
		document_id: 1,
		source_url: `https://example.org/item-${seq}`,
		item_type: "event",
		external_id: null,
		title: "Untitled",
		body: null,
		meta: null,
		occurred_at: null,
		source_key: "test",
		doc_url: "https://example.org/doc",
		// A real sha256 shape, so anything that mints an archive URL from it
		// (the brief's alert line does) gets a value archivePath() accepts.
		doc_content_hash:
			"0000000000000000000000000000000000000000000000000000000000000001",
		doc_type: "agenda",
		doc_title: null,
		doc_meeting_date: null,
		doc_location: null,
		doc_event_key: null,
		...over,
	};
}

function forecastItem(over: {
	city: string;
	periodName: string;
	isDaytime: boolean;
	occurred_at: string;
	body: string;
	external_id?: string;
	source_url?: string;
	temperature?: number;
	shortForecast?: string;
}): ItemRow {
	return item({
		item_type: "forecast_period",
		source_key: "nws-forecast",
		source_url: over.source_url ?? `https://forecast.weather.gov/${over.city}`,
		external_id: over.external_id ?? `grid:${over.occurred_at}:${over.city}`,
		title: `${over.city} — ${over.periodName}`,
		body: over.body,
		occurred_at: over.occurred_at,
		meta: JSON.stringify({
			city: over.city,
			periodName: over.periodName,
			isDaytime: over.isDaytime,
			...(over.temperature === undefined
				? {}
				: { temperature: over.temperature }),
			...(over.shortForecast === undefined
				? {}
				: { shortForecast: over.shortForecast }),
		}),
	});
}

function post(over: Partial<PostRow>): PostRow {
	seq++;
	return {
		id: seq,
		slug: `2026-08-16-post-${seq}`,
		post_type: "meeting_preview",
		tier: "A",
		status: "published",
		file_path: "content/published/x.md",
		meeting_date: null,
		gates: null,
		judge: null,
		source_count: 1,
		held_reason: null,
		published_via: "auto",
		created_at: "2026-08-16T00:00:00.000Z",
		published_at: "2026-08-16T12:00:00.000Z",
		...over,
	};
}

function emptyInputs(): BriefInputs {
	return {
		forecast: [],
		nwsAlerts: [],
		fire: [],
		calendarEvents: [],
		agendaItems: [],
		cvusdEvents: [],
		licenseEvents: [],
		publishedPosts: [],
		prevBriefPublishedAt: null,
	};
}

describe("laTimeOf", () => {
	test("formats a real instant in Pacific time", () => {
		assert.equal(laTimeOf("2026-08-18T01:00:00.000Z"), "6:00 PM");
	});
	test("date-only values and midnight-Pacific date-carriers yield no time", () => {
		assert.equal(laTimeOf("2026-08-17"), null);
		assert.equal(laTimeOf("2026-07-28T07:00:00.000Z"), null); // midnight PDT
		assert.equal(laTimeOf(null), null);
	});
});

describe("decodeEntities", () => {
	test("decodes ordinary entities in one pass", () => {
		assert.equal(decodeEntities("A &#038; B"), "A & B");
		assert.equal(decodeEntities("A &amp; B"), "A & B");
		assert.equal(decodeEntities("caf&#233;"), "café");
	});
	test("never double-unescapes and never materializes markup", () => {
		// Doubly-encoded ampersand: one level only, output is literal text.
		assert.equal(decodeEntities("&#38;amp;"), "&amp;");
		// "<" and ">" stay encoded — this string lands in markdown, where raw
		// HTML passes through.
		assert.equal(
			decodeEntities("&#60;script&#62;alert(1)&#60;/script&#62;"),
			"&#60;script&#62;alert(1)&#60;/script&#62;",
		);
		// Out-of-range / control-char code points are left alone, not thrown on.
		assert.equal(decodeEntities("&#1114112;"), "&#1114112;");
		assert.equal(decodeEntities("&#8;"), "&#8;");
	});
});

describe("selectWeather", () => {
	test("picks today's daytime and tonight's period per city, sorted by city", () => {
		const rows = [
			forecastItem({
				city: "Chino Hills",
				periodName: "Today",
				isDaytime: true,
				occurred_at: "2026-08-17T13:00:00.000Z",
				body: "Sunny, high near 89.",
			}),
			forecastItem({
				city: "Chino",
				periodName: "Today",
				isDaytime: true,
				occurred_at: "2026-08-17T13:00:00.000Z",
				body: "Sunny, high near 94.",
			}),
			forecastItem({
				city: "Chino",
				periodName: "Tonight",
				isDaytime: false,
				occurred_at: "2026-08-18T01:00:00.000Z",
				body: "Mostly clear, low around 68.",
			}),
			// Tomorrow's period must not leak into today's line.
			forecastItem({
				city: "Chino",
				periodName: "Tuesday",
				isDaytime: true,
				occurred_at: "2026-08-18T13:00:00.000Z",
				body: "Hot.",
			}),
		];
		const out = selectWeather(rows, NOW);
		assert.deepEqual(
			out.map((c) => c.city),
			["Chino", "Chino Hills"],
		);
		assert.deepEqual(
			out[0].periods.map((p) => p.name),
			["Today", "Tonight"],
		);
		assert.deepEqual(
			out[1].periods.map((p) => p.name),
			["Today"],
		);
	});

	test("a later-starting daytime period supersedes the morning one", () => {
		const rows = [
			forecastItem({
				city: "Chino",
				periodName: "Today",
				isDaytime: true,
				occurred_at: "2026-08-17T13:00:00.000Z",
				body: "Morning words.",
			}),
			forecastItem({
				city: "Chino",
				periodName: "This Afternoon",
				isDaytime: true,
				occurred_at: "2026-08-17T20:00:00.000Z",
				body: "Afternoon words.",
			}),
		];
		const out = selectWeather(rows, NOW);
		assert.deepEqual(
			out[0].periods.map((p) => p.name),
			["This Afternoon"],
		);
	});

	test("re-scraped periods dedupe by external_id, keeping the freshest row", () => {
		const shared = { external_id: "SGX/47,73:2026-08-17T13:00:00.000Z" };
		const rows = [
			forecastItem({
				city: "Chino",
				periodName: "Today",
				isDaytime: true,
				occurred_at: "2026-08-17T13:00:00.000Z",
				body: "Stale forecast.",
				...shared,
			}),
			forecastItem({
				city: "Chino",
				periodName: "Today",
				isDaytime: true,
				occurred_at: "2026-08-17T13:00:00.000Z",
				body: "Fresh forecast.",
				...shared,
			}),
		];
		const out = selectWeather(rows, NOW);
		assert.equal(out.length, 1);
		assert.equal(out[0].periods[0].body, "Fresh forecast.");
	});
});

describe("selectActiveAlerts", () => {
	const alert = (ends: string | null) =>
		item({
			item_type: "alert",
			source_key: "nws-alerts",
			title: "Heat Advisory",
			meta: ends === null ? "{}" : JSON.stringify({ ends }),
		});
	test("active means meta.ends strictly after now; no end time is not active", () => {
		const out = selectActiveAlerts(
			[
				alert("2026-08-17T20:00:00-07:00"),
				alert("2026-08-16T20:00:00-07:00"),
				alert(null),
			],
			NOW,
		);
		assert.equal(out.length, 1);
	});
});

describe("selectFireSafety", () => {
	test("24h window, chinoRelevant filter for the county feed, dedupe by source_url", () => {
		const rows = [
			item({
				item_type: "news_release",
				source_key: "sbcfire-news",
				title: "Structure fire in Chino",
				source_url: "https://sbcfire.org/a",
				occurred_at: "2026-08-17T02:00:00.000Z",
				meta: JSON.stringify({ chinoRelevant: true }),
			}),
			// Same permalink re-ingested: must collapse to one line.
			item({
				item_type: "news_release",
				source_key: "sbcfire-news",
				title: "Structure fire in Chino",
				source_url: "https://sbcfire.org/a",
				occurred_at: "2026-08-17T02:00:00.000Z",
				meta: JSON.stringify({ chinoRelevant: true }),
			}),
			// County-wide item not mentioning Chino: excluded by assembler decision.
			item({
				item_type: "news_release",
				source_key: "sbcfire-news",
				title: "Fire in Needles",
				source_url: "https://sbcfire.org/b",
				occurred_at: "2026-08-17T02:00:00.000Z",
				meta: JSON.stringify({ chinoRelevant: false }),
			}),
			// Local district: included with no relevance flag required.
			item({
				item_type: "alert",
				source_key: "cvfd-news",
				title: "CVFD alert",
				source_url: "https://chinovalleyfire.org/alert",
				occurred_at: "2026-08-17T01:00:00.000Z",
			}),
			// Older than 24h: out of window.
			item({
				item_type: "news_release",
				source_key: "cvfd-news",
				title: "Old news",
				source_url: "https://chinovalleyfire.org/old",
				occurred_at: "2026-08-15T01:00:00.000Z",
			}),
		];
		const out = selectFireSafety(rows, NOW);
		assert.deepEqual(out.map((r) => r.source_url).sort(), [
			"https://chinovalleyfire.org/alert",
			"https://sbcfire.org/a",
		]);
	});

	test("city Alert Center items pass through with no relevance flag required, same as cvfd-news", () => {
		const rows = [
			item({
				item_type: "alert",
				source_key: "chino-news-rss",
				title: "Boil Water Notice",
				source_url: "https://www.cityofchino.org/CivicAlerts.aspx?AID=1",
				occurred_at: "2026-08-17T02:00:00.000Z",
			}),
			item({
				item_type: "alert",
				source_key: "chinohills-news-rss",
				title: "Evacuation Warning",
				source_url: "https://www.chinohills.org/CivicAlerts.aspx?AID=2",
				occurred_at: "2026-08-17T02:00:00.000Z",
			}),
		];
		const out = selectFireSafety(rows, NOW);
		assert.deepEqual(out.map((r) => r.source_url).sort(), [
			"https://www.chinohills.org/CivicAlerts.aspx?AID=2",
			"https://www.cityofchino.org/CivicAlerts.aspx?AID=1",
		]);
	});
});

describe("selectTodayEvents", () => {
	test("today means the LA calendar day, not the UTC day", () => {
		const rows = [
			// 6 PM PDT Aug 17 = Aug 18 in UTC: still today.
			item({
				source_key: "sbclib-events",
				title: "Evening storytime",
				occurred_at: "2026-08-18T01:00:00.000Z",
			}),
			// 10 PM PDT Aug 16 = Aug 17 in UTC: yesterday, excluded.
			item({
				source_key: "sbclib-events",
				title: "Last night",
				occurred_at: "2026-08-17T05:00:00.000Z",
			}),
			// Tomorrow, excluded.
			item({
				source_key: "sbclib-events",
				title: "Tomorrow",
				occurred_at: "2026-08-18T18:00:00.000Z",
			}),
		];
		const out = selectTodayEvents(rows, NOW);
		assert.deepEqual(
			out.map((e) => e.title),
			["Evening storytime"],
		);
	});

	test("CBWCD District Holiday closures are filtered; recurrences dedupe by source_url", () => {
		const rows = [
			item({
				source_key: "cbwcd-events",
				title: "District Holiday: Christmas Eve",
				occurred_at: "2026-08-17T18:00:00.000Z",
			}),
			item({
				source_key: "cbwcd-events",
				title: "Garden class",
				source_url: "https://cbwcd.org/event/garden",
				occurred_at: "2026-08-17T18:00:00.000Z",
			}),
			item({
				source_key: "cbwcd-events",
				title: "Garden class",
				source_url: "https://cbwcd.org/event/garden",
				occurred_at: "2026-08-17T18:00:00.000Z",
			}),
		];
		const out = selectTodayEvents(rows, NOW);
		assert.equal(out.length, 1);
		assert.equal(out[0].title, "Garden class");
	});

	test("an edited CivicPlus event (new guid, same EID) renders once, freshest row", () => {
		// Chino's 2026-09-16 City Council meeting, as stored: the guid's
		// trailing ticks change on every edit.
		const url = "https://www.cityofchino.org/Calendar.aspx?EID=1836";
		const rows = [
			item({
				source_key: "chino-news-rss",
				title: "City Council - Regular Meeting",
				source_url: url,
				external_id: `${url}/639032105440000000`,
				occurred_at: "2026-08-18T01:00:00.000Z",
			}),
			item({
				source_key: "chino-news-rss",
				title: "City Council - Regular Meeting (Updated)",
				source_url: url,
				external_id: `${url}/639240344040000000`,
				occurred_at: "2026-08-18T01:00:00.000Z",
			}),
		];
		const out = selectTodayEvents(rows, NOW);
		assert.deepEqual(
			out.map((e) => e.title),
			["City Council - Regular Meeting (Updated)"],
		);
	});

	test("a matinee and an evening show sharing one season URL both survive", () => {
		// chinotheatre-events cites the season page for every performance, so
		// source_url alone cannot tell two same-day performances apart.
		const rows = [
			item({
				source_key: "chinotheatre-events",
				title: "THE GHOST TRAIN",
				source_url: "https://sites.google.com/view/chinocommunitytheatre/2026",
				external_id: "2026-08-17-1400-the-ghost-train",
				occurred_at: "2026-08-17T21:00:00.000Z",
			}),
			item({
				source_key: "chinotheatre-events",
				title: "THE GHOST TRAIN",
				source_url: "https://sites.google.com/view/chinocommunitytheatre/2026",
				external_id: "2026-08-17-1930-the-ghost-train",
				occurred_at: "2026-08-18T02:30:00.000Z",
			}),
		];
		const out = selectTodayEvents(rows, NOW);
		assert.deepEqual(
			out.map((e) => e.timeLabel),
			["2:00 PM", "7:30 PM"],
		);
	});

	test("events flagged meta.offsite are archived but never rendered", () => {
		// Planes of Fame lists its appearances at other people's airshows next to
		// its own programming; a Santa Maria airshow is not a Chino Valley event.
		const rows = [
			item({
				source_key: "planesoffame-events",
				title: "Central Coast AirFest, Santa Maria, CA",
				source_url: "https://www.centralcoastairfest.com/",
				occurred_at: "2026-08-17T18:00:00.000Z",
				meta: JSON.stringify({ venue: null, allDay: true, offsite: true }),
			}),
			item({
				source_key: "planesoffame-events",
				title: "Hangar Talk",
				source_url: "https://planesoffame.org/events-calendar2/Hangar-Talk-8",
				occurred_at: "2026-08-17T18:00:00.000Z",
				meta: JSON.stringify({
					venue: "Planes of Fame Air Museum",
					allDay: false,
					offsite: false,
				}),
			}),
		];
		const out = selectTodayEvents(rows, NOW);
		assert.deepEqual(
			out.map((e) => e.title),
			["Hangar Talk"],
		);
	});

	test("CivicPlus times normalize and venues decode entities", () => {
		const rows = [
			item({
				source_key: "chino-news-rss",
				title: "Planning Commission Meeting",
				occurred_at: "2026-08-18T01:00:00.000Z",
				meta: JSON.stringify({
					eventTimes: "06:00 PM - 11:59 PM",
					location: "13220 Central AvenueChino, CA 91710",
				}),
			}),
			item({
				source_key: "cbwcd-events",
				title: "Compost giveaway",
				occurred_at: "2026-08-17T15:00:00.000Z",
				meta: JSON.stringify({
					venue: "Waterwise Community Center &#038; District",
					allDay: false,
				}),
			}),
		];
		const out = selectTodayEvents(rows, NOW);
		const civic = out.find((e) => e.title === "Planning Commission Meeting");
		assert.equal(civic?.timeLabel, "06:00 PM");
		assert.equal(civic?.venue, "13220 Central Avenue, Chino, CA 91710");
		const cbwcd = out.find((e) => e.title === "Compost giveaway");
		assert.equal(cbwcd?.venue, "Waterwise Community Center & District");
		assert.equal(cbwcd?.timeLabel, "8:00 AM");
	});
});

describe("holidayClosureName", () => {
	test("a title has to name a holiday AND say it is a closure", () => {
		assert.equal(holidayClosureName("Closure - Labor Day"), "Labor Day");
		assert.equal(
			holidayClosureName(
				"Labor Day (CVUSD offices and school sites are closed)",
			),
			"Labor Day",
		);
		assert.equal(
			holidayClosureName("Labor Day Holiday (No School)"),
			"Labor Day",
		);
		// A holiday with no closure in it is an event; a closure naming no
		// holiday is somebody's one-off and stays in its source's words.
		assert.equal(holidayClosureName("Labor Day Parade"), null);
		assert.equal(holidayClosureName("Pool closed for maintenance"), null);
	});

	test("school breaks close the same calendars and group the same way", () => {
		assert.equal(
			holidayClosureName("Winter Recess (No School)"),
			"Winter Break",
		);
		assert.equal(
			holidayClosureName("Spring Break - No School"),
			"Spring Break",
		);
	});
});

describe("groupHolidayClosures", () => {
	// The five bullets Labor Day 2026 actually put in the brief, as their rows.
	function laborDayRows(): ItemRow[] {
		return [
			item({
				source_key: "chino-news-rss",
				title: "Closure - Labor Day",
				source_url: "https://www.cityofchino.org/Calendar.aspx?EID=1",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({
					eventTimes: "12:00 AM",
					location: "13220 Central AvenueChino, CA 91710",
				}),
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Labor Day (CVUSD offices and school sites are closed)",
				source_url: "https://www.chino.k12.ca.us/event_view?event_id=1",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({
					calendar: "CVUSD District Calendar",
					venue: "CVUSD District Calendar",
					allDay: true,
				}),
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Labor Day (No School)",
				source_url: "https://donlugo.chino.k12.ca.us/event_view?event_id=2",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({
					calendar: "Don Antonio Lugo High School",
					venue: "Don Antonio Lugo High School",
					allDay: true,
				}),
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Labor Day Holiday (No School)",
				source_url: "https://ayala.chino.k12.ca.us/event_view?event_id=3",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({
					calendar: "Ruben S. Ayala High School",
					venue: "Ruben S. Ayala High School",
					allDay: true,
				}),
			}),
			item({
				source_key: "chino-news-rss",
				title: "Labor Day - City Facilities Closed",
				source_url: "https://www.cityofchino.org/Calendar.aspx?EID=2",
				occurred_at: "2026-08-17T14:30:00.000Z",
				meta: JSON.stringify({
					eventTimes: "07:30 AM - 05:30 PM",
					location: "13220 Central AvenueChino, CA 91710",
				}),
			}),
		];
	}

	test("one holiday's notices become one line naming who is closed", () => {
		const { closures, rest } = groupHolidayClosures(
			selectTodayEvents(laborDayRows(), NOW),
		);
		assert.equal(rest.length, 0);
		assert.equal(closures.length, 1);
		assert.equal(closures[0].holiday, "Labor Day");
		assert.deepEqual(
			closures[0].closed.map((c) => c.label),
			[
				"City of Chino",
				"CVUSD",
				"Don Antonio Lugo High School",
				"Ruben S. Ayala High School",
			],
		);
		// The city's second notice folds into the city's link — and is still a
		// source the line rests on.
		assert.deepEqual(closures[0].foldedUrls, [
			"https://www.cityofchino.org/Calendar.aspx?EID=2",
		]);
	});

	test("a holiday event a reader can attend keeps its own line", () => {
		const rows = [
			item({
				source_key: "chino-news-rss",
				title: "Closure - Memorial Day",
				occurred_at: "2026-08-17T07:00:00.000Z",
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Memorial Day (No School)",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({ calendar: "Chino High School", allDay: true }),
			}),
			// Names the holiday, says nothing about closing: an event, not a notice.
			item({
				source_key: "chino-news-rss",
				title: "Memorial Day Ceremony",
				occurred_at: "2026-08-17T17:00:00.000Z",
			}),
		];
		const { closures, rest } = groupHolidayClosures(
			selectTodayEvents(rows, NOW),
		);
		assert.equal(closures.length, 1);
		assert.deepEqual(
			closures[0].closed.map((c) => c.label),
			["City of Chino", "Chino High School"],
		);
		assert.deepEqual(
			rest.map((e) => e.title),
			["Memorial Day Ceremony"],
		);
	});

	test("a lone closure notice is not a repetition, so it keeps its own words", () => {
		const rows = [
			item({
				source_key: "chino-news-rss",
				title: "Closure - Veterans Day",
				occurred_at: "2026-08-17T07:00:00.000Z",
			}),
		];
		const { closures, rest } = groupHolidayClosures(
			selectTodayEvents(rows, NOW),
		);
		assert.equal(closures.length, 0);
		assert.deepEqual(
			rest.map((e) => e.title),
			["Closure - Veterans Day"],
		);
	});

	test("the specific holiday wins: Christmas Eve is not Christmas", () => {
		const rows = [
			item({
				source_key: "chino-news-rss",
				title: "Christmas Eve - City Facilities Closed",
				occurred_at: "2026-08-17T07:00:00.000Z",
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Christmas Eve (No School)",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({ calendar: "Chino High School", allDay: true }),
			}),
		];
		const { closures } = groupHolidayClosures(selectTodayEvents(rows, NOW));
		assert.equal(closures.length, 1);
		assert.equal(closures[0].holiday, "Christmas Eve");
	});

	test("a notice from a calendar with no reader-facing name stays its own line", () => {
		const rows = [
			item({
				source_key: "some-new-calendar",
				title: "Labor Day - Offices Closed",
				occurred_at: "2026-08-17T07:00:00.000Z",
			}),
			item({
				source_key: "chino-news-rss",
				title: "Closure - Labor Day",
				occurred_at: "2026-08-17T07:00:00.000Z",
			}),
		];
		const { closures, rest } = groupHolidayClosures(
			selectTodayEvents(rows, NOW),
		);
		// One attributable notice left: not a repetition either.
		assert.equal(closures.length, 0);
		assert.equal(rest.length, 2);
	});
});

describe("selectUpcomingEvents", () => {
	test("LLM-read events stay off until approved", () => {
		const held = (approved: boolean) =>
			item({
				source_key: "cym-newsletter-mail",
				title: approved ? "Approved" : "Pending",
				external_id: approved ? "a" : "p",
				occurred_at: "2026-08-25T18:00:00.000Z",
				meta: JSON.stringify({ review: approved ? "approved" : "pending" }),
			});
		assert.deepEqual(
			selectUpcomingEvents([held(false), held(true)], NOW).map((e) => e.title),
			["Approved"],
		);
	});

	test("the default horizon is 30 LA days, exclusive of today", () => {
		const rows = [
			item({
				source_key: "sbclib-events",
				title: "Day 8",
				occurred_at: "2026-08-25T18:00:00.000Z",
			}),
			// Day 30 exactly: included.
			item({
				source_key: "cbwcd-events",
				title: "Day 30",
				occurred_at: "2026-09-16T16:00:00.000Z",
			}),
			// Day 31: out of the horizon.
			item({
				source_key: "cbwcd-events",
				title: "Day 31",
				occurred_at: "2026-09-17T16:00:00.000Z",
			}),
		];
		assert.deepEqual(
			selectUpcomingEvents(rows, NOW).map((e) => e.title),
			["Day 8", "Day 30"],
		);
	});

	test("a whole show run sharing one season URL keeps every performance", () => {
		// 7:30 PM PDT on Sept 3, 10 and 15 (the next UTC day each time), all
		// inside the 30-day horizon from NOW.
		const rows = ["04", "11", "16"].map((utcDay) =>
			item({
				source_key: "chinotheatre-events",
				title: "THE GHOST TRAIN",
				source_url: "https://sites.google.com/view/chinocommunitytheatre/2026",
				external_id: `2026-09-${utcDay}-1930-the-ghost-train`,
				occurred_at: `2026-09-${utcDay}T02:30:00.000Z`,
			}),
		);
		assert.equal(selectUpcomingEvents(rows, NOW).length, 3);
	});

	test("the window is (today, today+horizon] in LA days; closures stay filtered", () => {
		const rows = [
			// Today: excluded — it lives in the brief body.
			item({
				source_key: "sbclib-events",
				title: "Today's storytime",
				occurred_at: "2026-08-17T18:00:00.000Z",
			}),
			// Tomorrow evening (UTC already Aug 19): included, dated Aug 18.
			item({
				source_key: "sbclib-events",
				title: "Tomorrow's craft corner",
				occurred_at: "2026-08-19T01:00:00.000Z",
			}),
			// Day 7 exactly: included.
			item({
				source_key: "cbwcd-events",
				title: "Garden class",
				occurred_at: "2026-08-24T16:00:00.000Z",
			}),
			// Day 8: out of the horizon.
			item({
				source_key: "cbwcd-events",
				title: "Too far out",
				occurred_at: "2026-08-25T16:00:00.000Z",
			}),
			// Closure notice inside the window: still filtered.
			item({
				source_key: "cbwcd-events",
				title: "District Holiday: Christmas Eve",
				occurred_at: "2026-08-20T16:00:00.000Z",
			}),
		];
		const out = selectUpcomingEvents(rows, NOW, 7);
		assert.deepEqual(
			out.map((e) => [e.date, e.title]),
			[
				["2026-08-18", "Tomorrow's craft corner"],
				["2026-08-24", "Garden class"],
			],
		);
	});
});

describe("selectTodayMeetings", () => {
	test("agenda items group to one line per document; cvusd date-only events carry no time", () => {
		const agenda = [
			item({
				item_type: "agenda_item",
				source_key: "chinohills-agendas",
				title: "Item 1",
				doc_url: "https://chinohills.org/agenda/123",
				doc_title: "City Council Regular Meeting",
				doc_meeting_date: "2026-08-17",
			}),
			item({
				item_type: "agenda_item",
				source_key: "chinohills-agendas",
				title: "Item 2",
				doc_url: "https://chinohills.org/agenda/123",
				doc_title: "City Council Regular Meeting",
				doc_meeting_date: "2026-08-17",
			}),
			item({
				item_type: "agenda_item",
				source_key: "chino-legistar",
				title: "Other day",
				doc_url: "https://chino.legistar.com/agenda/9",
				doc_meeting_date: "2026-08-19",
			}),
		];
		const cvusd = [
			item({
				item_type: "event",
				source_key: "cvusd-board",
				title: "Board of Education Regular Meeting — 2026-08-17",
				source_url: "https://example.org/cvusd-agenda.pdf",
				occurred_at: "2026-08-17",
			}),
		];
		const out = selectTodayMeetings(agenda, cvusd, NOW);
		assert.equal(out.length, 2);
		const council = out.find((m) => m.title === "City Council Regular Meeting");
		assert.ok(council);
		const board = out.find((m) => m.title.startsWith("Board of Education"));
		assert.equal(board?.timeLabel, null);
	});
});

describe("new on the record", () => {
	test("posts published after the previous brief, excluding briefs themselves", () => {
		const posts = [
			post({
				slug: "2026-08-16-old-recap",
				published_at: "2026-08-16T05:00:00.000Z",
			}),
			post({
				slug: "2026-08-16-fresh-preview",
				published_at: "2026-08-16T18:00:00.000Z",
			}),
			post({
				slug: "2026-08-16-daily-brief",
				post_type: "daily-brief",
				published_at: "2026-08-16T18:30:00.000Z",
			}),
			post({
				slug: "2026-08-16-still-queued",
				status: "queued",
				published_at: null,
			}),
		];
		const out = selectNewRecordPosts(posts, "2026-08-16T13:00:00.000Z");
		assert.deepEqual(
			out.map((p) => p.slug),
			["2026-08-16-fresh-preview"],
		);
	});

	test("license events dedupe by external_id, not their shared report URL", () => {
		const url =
			"https://www.abc.ca.gov/licensing/licensing-reports/status-changes/";
		const rows = [
			item({
				item_type: "license_event",
				source_key: "abc-licenses",
				title: "A — Type 20 ACTIVE→REVPEN",
				source_url: url,
				external_id: "399692",
				occurred_at: "2026-08-17",
			}),
			item({
				item_type: "license_event",
				source_key: "abc-licenses",
				title: "B — Type 41 ACTIVE→REVPEN",
				source_url: url,
				external_id: "647201",
				occurred_at: "2026-08-17",
			}),
			item({
				item_type: "license_event",
				source_key: "abc-licenses",
				title: "Old",
				source_url: url,
				external_id: "111111",
				occurred_at: "2026-08-10",
			}),
		];
		const out = selectFreshLicenseEvents(rows, NOW);
		assert.equal(out.length, 2);
	});
});

describe("postTitleFromFile", () => {
	test("reads the frontmatter title, falling back to slug words", () => {
		// A committed fixture, not a real published post — corrections
		// legitimately edit those, and this test must not break on one. The
		// fixture body carries a decoy `title:` line, pinning that a body line
		// can never shadow the frontmatter title (first match wins).
		const fixture = post({
			slug: "2026-08-17-fixture-post",
			file_path: "src/pipeline/__fixtures__/frontmatter-title.md",
		});
		assert.equal(
			postTitleFromFile(fixture),
			"Fixture Post — Title Reader Check",
		);
		const gone = post({
			slug: "2026-08-16-vanished-preview",
			file_path: "content/published/does-not-exist.md",
		});
		assert.equal(postTitleFromFile(gone), "vanished preview");
	});
});

describe("assembleBrief", () => {
	function quietInputs(): BriefInputs {
		return {
			...emptyInputs(),
			forecast: [
				forecastItem({
					city: "Chino",
					periodName: "Today",
					isDaytime: true,
					occurred_at: "2026-08-17T13:00:00.000Z",
					body: "Sunny, high near 94.",
					source_url: "https://forecast.weather.gov/chino",
				}),
				forecastItem({
					city: "Chino Hills",
					periodName: "Today",
					isDaytime: true,
					occurred_at: "2026-08-17T13:00:00.000Z",
					body: "Sunny, high near 89.",
					source_url: "https://forecast.weather.gov/chino-hills",
				}),
			],
		};
	}

	test("election results escape registrar text and link to the results page", () => {
		const { post } = assembleBrief(
			{
				...quietInputs(),
				electionResults: [
					{
						title: "City of Chino *MEASURE* F",
						body: "YES_A 10 (100.00%)",
						source_url: "https://results.rov.sbcounty.gov/",
						occurred_at: "2026-08-01T00:00:00.000Z",
						meta: JSON.stringify({ report: "Summary Report #5" }),
					} as ItemRow,
				],
				electionPageExists: (date) => date === "2026-08-01",
			},
			NOW,
		);
		assert.match(
			post.bodyMd,
			/\*\*City of Chino \\\*MEASURE\\\* F:\*\* YES\\_A 10/,
		);
		assert.match(post.bodyMd, /\(\/elections\/2026-08-01\/\)/);
	});

	test("certified election results drop the unofficial label", () => {
		const row = (status: string) =>
			({
				title: "City of Chino MEASURE F",
				body: "YES 10 (100.00%)",
				source_url: "https://results.rov.sbcounty.gov/",
				occurred_at: "2026-08-01T00:00:00.000Z",
				meta: JSON.stringify({ report: "x", status }),
			}) as ItemRow;
		const body = (status: string) =>
			assembleBrief({ ...quietInputs(), electionResults: [row(status)] }, NOW)
				.post.bodyMd;
		assert.match(
			body("Final Unofficial Election Night Results"),
			/Unofficial until/,
		);
		assert.doesNotMatch(body("Certified Final Results"), /Unofficial until/);
	});

	test("a quiet day is weather-only, labeled plainly, with non-empty sources", () => {
		const { post: p } = assembleBrief(quietInputs(), NOW);
		assert.equal(p.slug, "2026-08-17-daily-brief");
		assert.equal(p.postType, "daily-brief");
		assert.equal(p.tier, "A");
		assert.equal(p.briefDate, "2026-08-17");
		assert.deepEqual(p.sources, [
			"https://forecast.weather.gov/chino",
			"https://forecast.weather.gov/chino-hills",
		]);
		// The quiet label states what the morning is; it does not roll-call
		// alarming things that didn't happen.
		assert.match(
			p.bodyMd,
			/A quiet morning — nothing new beyond the forecast\./,
		);
		assert.doesNotMatch(p.bodyMd, /fire/i);
		assert.doesNotMatch(p.bodyMd, /## Fire & safety/);
		assert.doesNotMatch(p.bodyMd, /## Today/);
		assert.doesNotMatch(p.bodyMd, /## New on the record/);
		assert.doesNotMatch(p.bodyMd, /minutes/i);
	});

	test("populated sections render with per-item citations and a deduped source union", () => {
		const inputs = quietInputs();
		inputs.fire = [
			item({
				item_type: "news_release",
				source_key: "sbcfire-news",
				title: "Vegetation fire near Chino Hills",
				source_url: "https://sbcfire.org/veg-fire",
				occurred_at: "2026-08-17T04:00:00.000Z",
				meta: JSON.stringify({ chinoRelevant: true, bodyIsFullText: true }),
				body: "PRIVATE NAME MUST NOT RENDER",
			}),
		];
		inputs.calendarEvents = [
			item({
				source_key: "sbclib-events",
				title: "Preschool Storytime",
				source_url: "https://library.sbcounty.gov/event/storytime",
				occurred_at: "2026-08-17T18:00:00.000Z",
				meta: JSON.stringify({ venue: "Chino Branch Library" }),
			}),
		];
		inputs.publishedPosts = [
			post({
				slug: "2026-08-17-chino-city-council-preview",
				published_at: "2026-08-17T01:00:00.000Z",
			}),
		];
		inputs.prevBriefPublishedAt = "2026-08-16T13:10:00.000Z";
		const { post: p } = assembleBrief(inputs, NOW);
		assert.match(p.bodyMd, /## Fire & safety/);
		assert.match(
			p.bodyMd,
			/\[Vegetation fire near Chino Hills\]\(https:\/\/sbcfire\.org\/veg-fire\)/,
		);
		// Fire bodies never render — title + link only.
		assert.doesNotMatch(p.bodyMd, /PRIVATE NAME MUST NOT RENDER/);
		assert.match(p.bodyMd, /11:00 AM — \[Preschool Storytime\]/);
		assert.match(
			p.bodyMd,
			/\[chino city council preview\]\(\/posts\/2026-08-17-chino-city-council-preview\/\)/,
		);
		assert.doesNotMatch(p.bodyMd, /A quiet morning/);
		assert.ok(new Set(p.sources).has("https://sbcfire.org/veg-fire"));
		assert.equal(new Set(p.sources).size, p.sources.length);
	});

	// The live bug (2026-08-31): the brief linked the week's digest as
	// /posts/2026-W36-news-digest/, but the site publishes it at the lowercased
	// slug Astro's glob loader derives from the filename. The uppercase URL
	// 404d with an empty body, so the reader saw a blank page.
	test("links a post at its lowercased slug, which is the URL the site serves", () => {
		const inputs = quietInputs();
		inputs.publishedPosts = [
			post({
				slug: "2026-W36-news-digest",
				post_type: "news_digest",
				file_path: "content/published/2026-W36-news-digest.md",
				published_at: "2026-08-17T01:00:00.000Z",
			}),
		];
		inputs.prevBriefPublishedAt = "2026-08-16T13:10:00.000Z";
		const { post: p } = assembleBrief(inputs, NOW);
		assert.match(p.bodyMd, /\(\/posts\/2026-w36-news-digest\/\)/);
		assert.doesNotMatch(p.bodyMd, /2026-W36/);
	});

	test("city Alert Center items render in Fire & safety under their city's label", () => {
		const inputs = quietInputs();
		inputs.fire = [
			item({
				item_type: "alert",
				source_key: "chino-news-rss",
				title: "Boil Water Notice",
				source_url: "https://www.cityofchino.org/CivicAlerts.aspx?AID=1",
				occurred_at: "2026-08-17T04:00:00.000Z",
			}),
			item({
				item_type: "alert",
				source_key: "chinohills-news-rss",
				title: "Evacuation Warning",
				source_url: "https://www.chinohills.org/CivicAlerts.aspx?AID=2",
				occurred_at: "2026-08-17T04:00:00.000Z",
			}),
		];
		const { post: p } = assembleBrief(inputs, NOW);
		assert.match(
			p.bodyMd,
			/\[Boil Water Notice\]\(https:\/\/www\.cityofchino\.org\/CivicAlerts\.aspx\?AID=1\) \(City of Chino\)/,
		);
		assert.match(
			p.bodyMd,
			/\[Evacuation Warning\]\(https:\/\/www\.chinohills\.org\/CivicAlerts\.aspx\?AID=2\) \(City of Chino Hills\)/,
		);
	});

	test("a holiday renders as one Today line, and every notice stays cited", () => {
		const inputs = quietInputs();
		inputs.calendarEvents = [
			item({
				source_key: "chino-news-rss",
				title: "Closure - Labor Day",
				source_url: "https://www.cityofchino.org/Calendar.aspx?EID=1",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({ eventTimes: "12:00 AM" }),
			}),
			item({
				source_key: "chino-news-rss",
				title: "Labor Day - City Facilities Closed",
				source_url: "https://www.cityofchino.org/Calendar.aspx?EID=2",
				occurred_at: "2026-08-17T14:30:00.000Z",
				meta: JSON.stringify({ eventTimes: "07:30 AM - 05:30 PM" }),
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Labor Day (CVUSD offices and school sites are closed)",
				source_url: "https://www.chino.k12.ca.us/event_view?event_id=1",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({
					calendar: "CVUSD District Calendar",
					allDay: true,
				}),
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Labor Day (No School)",
				source_url: "https://donlugo.chino.k12.ca.us/event_view?event_id=2",
				occurred_at: "2026-08-17T07:00:00.000Z",
				meta: JSON.stringify({
					calendar: "Don Antonio Lugo High School",
					allDay: true,
				}),
			}),
			// An ordinary event on the holiday still gets its own line.
			item({
				source_key: "sbclib-events",
				title: "Preschool Storytime",
				source_url: "https://library.sbcounty.gov/event/storytime",
				occurred_at: "2026-08-17T18:00:00.000Z",
				meta: JSON.stringify({ venue: "Chino Branch Library" }),
			}),
		];
		const { post: p } = assembleBrief(inputs, NOW);
		assert.match(
			p.bodyMd,
			/- \*\*Labor Day\*\* — closed: \[City of Chino\]\(https:\/\/www\.cityofchino\.org\/Calendar\.aspx\?EID=1\), \[CVUSD\]\(https:\/\/www\.chino\.k12\.ca\.us\/event_view\?event_id=1\), \[Don Antonio Lugo High School\]\(https:\/\/donlugo\.chino\.k12\.ca\.us\/event_view\?event_id=2\)\n/,
		);
		// One line, not four: the sources' own wordings are gone from the body.
		assert.doesNotMatch(p.bodyMd, /No School/);
		assert.doesNotMatch(p.bodyMd, /City Facilities Closed/);
		assert.equal((p.bodyMd.match(/Labor Day/g) ?? []).length, 1);
		// The folded second city notice is still in the record.
		assert.ok(
			new Set(p.sources).has("https://www.cityofchino.org/Calendar.aspx?EID=2"),
		);
		// The rest of the day is untouched.
		assert.match(p.bodyMd, /11:00 AM — \[Preschool Storytime\]/);
	});

	test("week-ahead events ship as frontmatter, not body, and join sources", () => {
		const inputs = quietInputs();
		inputs.calendarEvents = [
			item({
				source_key: "sbclib-events",
				title: "Tomorrow's craft corner",
				source_url: "https://library.sbcounty.gov/event/craft-tomorrow",
				occurred_at: "2026-08-18T18:00:00.000Z",
				meta: JSON.stringify({ venue: "Chino Branch Library" }),
			}),
		];
		const { post: p } = assembleBrief(inputs, NOW);
		assert.deepEqual(p.eventsAhead, [
			{
				date: "2026-08-18",
				time: "11:00 AM",
				title: "Tomorrow's craft corner",
				venue: "Chino Branch Library",
				url: "https://library.sbcounty.gov/event/craft-tomorrow",
			},
		]);
		// The rail is layout; the body stays today's brief.
		assert.doesNotMatch(p.bodyMd, /craft corner/i);
		assert.ok(
			new Set(p.sources).has(
				"https://library.sbcounty.gov/event/craft-tomorrow",
			),
		);
		// And the frontmatter serializes as a structured list the site schema
		// can validate.
		const file = renderPostFile(p, "2026-08-17T13:05:00.000Z");
		assert.match(file, /events_ahead:\n {2}- date: "2026-08-18"/);
		assert.match(file, /"Tomorrow's craft corner"/);
	});

	test("a holiday ahead is one rail row, and every notice keeps its link", () => {
		const inputs = quietInputs();
		inputs.calendarEvents = [
			// Tomorrow is the holiday: the city posts it twice, the district and
			// one school once each.
			item({
				source_key: "chino-news-rss",
				title: "Closure - Veterans Day",
				source_url: "https://www.cityofchino.org/Calendar.aspx?EID=11",
				occurred_at: "2026-08-18T07:00:00.000Z",
				meta: JSON.stringify({ eventTimes: "12:00 AM" }),
			}),
			item({
				source_key: "chino-news-rss",
				title: "Veterans Day - City Facilities Closed",
				source_url: "https://www.cityofchino.org/Calendar.aspx?EID=12",
				occurred_at: "2026-08-18T14:30:00.000Z",
				meta: JSON.stringify({ eventTimes: "07:30 AM - 05:30 PM" }),
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Veterans Day (CVUSD offices and school sites are closed)",
				source_url: "https://www.chino.k12.ca.us/event_view?event_id=11",
				occurred_at: "2026-08-18T07:00:00.000Z",
				meta: JSON.stringify({
					calendar: "CVUSD District Calendar",
					allDay: true,
				}),
			}),
			// Same day, an ordinary event: untouched.
			item({
				source_key: "sbclib-events",
				title: "Preschool Storytime",
				source_url: "https://library.sbcounty.gov/event/storytime",
				occurred_at: "2026-08-18T18:00:00.000Z",
				meta: JSON.stringify({ venue: "Chino Branch Library" }),
			}),
			// A different day's closure is a different row — days never merge.
			item({
				source_key: "chino-news-rss",
				title: "Closure - Thanksgiving",
				source_url: "https://www.cityofchino.org/Calendar.aspx?EID=21",
				occurred_at: "2026-08-25T07:00:00.000Z",
				meta: JSON.stringify({ eventTimes: "12:00 AM" }),
			}),
			item({
				source_key: "cvusd-calendar",
				title: "Thanksgiving (No School)",
				source_url: "https://ayala.chino.k12.ca.us/event_view?event_id=21",
				occurred_at: "2026-08-25T07:00:00.000Z",
				meta: JSON.stringify({
					calendar: "Ruben S. Ayala High School",
					allDay: true,
				}),
			}),
		];
		const { post: p } = assembleBrief(inputs, NOW);
		assert.deepEqual(p.eventsAhead, [
			{
				date: "2026-08-18",
				time: null,
				title: "Veterans Day",
				venue: null,
				url: "https://www.cityofchino.org/Calendar.aspx?EID=11",
				closed: [
					{
						label: "City of Chino",
						url: "https://www.cityofchino.org/Calendar.aspx?EID=11",
					},
					{
						label: "CVUSD",
						url: "https://www.chino.k12.ca.us/event_view?event_id=11",
					},
				],
			},
			{
				date: "2026-08-18",
				time: "11:00 AM",
				title: "Preschool Storytime",
				venue: "Chino Branch Library",
				url: "https://library.sbcounty.gov/event/storytime",
			},
			{
				date: "2026-08-25",
				time: null,
				title: "Thanksgiving",
				venue: null,
				url: "https://www.cityofchino.org/Calendar.aspx?EID=21",
				closed: [
					{
						label: "City of Chino",
						url: "https://www.cityofchino.org/Calendar.aspx?EID=21",
					},
					{
						label: "Ruben S. Ayala High School",
						url: "https://ayala.chino.k12.ca.us/event_view?event_id=21",
					},
				],
			},
		]);
		// The city's second Veterans Day notice has no row and no link of its
		// own, and is still in the record.
		assert.ok(
			new Set(p.sources).has(
				"https://www.cityofchino.org/Calendar.aspx?EID=12",
			),
		);
		// The rail is still layout, not body.
		assert.doesNotMatch(p.bodyMd, /Veterans Day/);
		// And it serializes as a nested list the site schema can validate.
		const file = renderPostFile(p, "2026-08-17T13:05:00.000Z");
		assert.match(
			file,
			/ {4}closed:\n {6}- label: "City of Chino"\n {8}url: "https:\/\/www\.cityofchino\.org\/Calendar\.aspx\?EID=11"/,
		);
	});

	test("the farmers market line renders on Wednesdays only, with its source", () => {
		const monday = assembleBrief(quietInputs(), NOW);
		assert.doesNotMatch(monday.post.bodyMd, /Heritage Farmers Market/);
		const wednesday = assembleBrief(quietInputs(), WEDNESDAY);
		assert.equal(wednesday.post.slug, "2026-08-19-daily-brief");
		assert.match(
			wednesday.post.bodyMd,
			/A quiet morning — nothing new beyond the forecast and today's schedule\./,
		);
		assert.match(wednesday.post.bodyMd, /Heritage Farmers Market/);
		assert.ok(
			new Set(wednesday.post.sources).has(
				"https://heritagefarmersmarket.org/chino-hills",
			),
		);
		assert.ok(isLaWednesday(WEDNESDAY));
		assert.ok(!isLaWednesday(NOW));
	});
});

// buildDailyBrief queries a city source's 'alert' items separately from
// FIRE_SOURCES (whose query pulls 'news_release' and 'alert' together) and
// merges only those into the fire input — the guard against a city news
// release leaking into Fire & safety lives in that query split, not in
// selectFireSafety, so it can only be proven against a real db.
describe("buildDailyBrief: city Alert Center query split", () => {
	function seedItem(
		db: Db,
		sourceKey: string,
		itemType: string,
		opts: { title: string; url: string; occurredAt: string },
	): void {
		const sourceId = db.upsertSource({
			key: sourceKey,
			name: sourceKey,
			base_url: "https://example.gov",
			method: "rss",
		});
		const { id: documentId } = db.insertDocument({
			source_id: sourceId,
			url: opts.url,
			doc_type: "feed",
			content_hash: `hash-${opts.url}`,
			raw_path: "/raw/path",
		});
		db.insertItem({
			document_id: documentId,
			source_url: opts.url,
			item_type: itemType,
			external_id: opts.url,
			title: opts.title,
			occurred_at: opts.occurredAt,
		});
	}

	test("a city alert reaches Fire & safety; a city news release does not", () => {
		const db = openDb(":memory:");
		seedItem(db, "chino-news-rss", "alert", {
			title: "Boil Water Notice",
			url: "https://www.cityofchino.org/CivicAlerts.aspx?AID=1",
			occurredAt: "2026-08-17T02:00:00.000Z",
		});
		seedItem(db, "chinohills-news-rss", "news_release", {
			title: "New library hours announced",
			url: "https://www.chinohills.org/CivicAlerts.aspx?AID=2",
			occurredAt: "2026-08-17T02:00:00.000Z",
		});

		const { post } = buildDailyBrief(db, NOW);

		assert.match(post.bodyMd, /## Fire & safety/);
		assert.match(post.bodyMd, /Boil Water Notice/);
		assert.match(post.bodyMd, /\(City of Chino\)/);
		assert.doesNotMatch(post.bodyMd, /New library hours announced/);
	});
});

describe("DAILY_BRIEF_PREREQUISITE_SOURCES", () => {
	test("contains exactly the 20 canonical prerequisite source keys", () => {
		assert.equal(DAILY_BRIEF_PREREQUISITE_SOURCES.length, 20);
		assert.deepEqual(
			[...DAILY_BRIEF_PREREQUISITE_SOURCES],
			[
				"nws-forecast",
				"nws-alerts",
				"sbcfire-news",
				"cvfd-news",
				"chino-news-rss",
				"chinohills-news-rss",
				"usgs-quakes",
				"chino-legistar",
				"chino-agendacenter",
				"chinohills-agendas",
				"cvusd-board",
				"sbclib-events",
				"sbparks-events",
				"cbwcd-events",
				"yanksair-events",
				"planesoffame-events",
				"cvusd-calendar",
				"chinotheatre-events",
				"cym-newsletter-mail",
				"abc-licenses",
			],
		);
	});
});

describe("assertPrerequisitesFresh", () => {
	function populateSource(
		db: ReturnType<typeof openDb>,
		sourceKey: string,
		opts: {
			runStatus?: "success" | "failure" | "running";
			runFinishedAt?: string;
			docFetchedAt?: string | null;
			errorMessage?: string;
		} = {},
	) {
		const sourceId = db.upsertSource({
			key: sourceKey,
			name: sourceKey,
			base_url: `https://example.org/${sourceKey}`,
			method: "html",
		});

		const status = opts.runStatus ?? "success";
		const finishedAt =
			status === "running"
				? null
				: (opts.runFinishedAt ?? "2026-08-17T12:55:00.000Z");

		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, error_message, documents_count, items_count)
         VALUES (?, '2026-08-17T12:50:00.000Z', ?, ?, ?, 1, 1)`,
			)
			.run(sourceKey, finishedAt, status, opts.errorMessage ?? null);

		if (opts.docFetchedAt !== null) {
			const fetchedAt = opts.docFetchedAt ?? "2026-08-17T12:52:00.000Z";
			db.raw
				.prepare(
					`INSERT INTO documents (source_id, url, doc_type, fetched_at, content_hash, raw_path)
           VALUES (?, ?, 'agenda', ?, 'hash', '/raw/path')`,
				)
				.run(sourceId, `https://example.org/${sourceKey}/doc`, fetchedAt);
		}
	}

	function createAllFreshDb() {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			populateSource(db, key);
		}
		return db;
	}

	test("passes when all 19 sources succeeded and fetched today", () => {
		const db = createAllFreshDb();
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.fresh, true);
		assert.equal(res.staleSources.length, 0);
	});

	test("fails when a single scrape run failed", () => {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			if (key === "sbcfire-news") {
				populateSource(db, key, {
					runStatus: "failure",
					errorMessage: "HTTP 500",
				});
			} else {
				populateSource(db, key);
			}
		}
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.fresh, false);
		assert.equal(res.staleSources.length, 1);
		assert.equal(res.staleSources[0].sourceKey, "sbcfire-news");
		assert.match(res.staleSources[0].reason, /latest scrape run failed/);
	});

	test("an optional source failing degrades the brief but does not block it", () => {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			if (key === "cbwcd-events") {
				populateSource(db, key, {
					runStatus: "failure",
					errorMessage: "The operation was aborted due to timeout",
				});
			} else {
				populateSource(db, key);
			}
		}
		const res = assertPrerequisitesFresh(db, NOW);
		// The record IS incomplete, and `fresh` still says so honestly...
		assert.equal(res.fresh, false);
		// ...but nothing here justifies publishing no brief at all. This is the
		// 2026-08-20 cbwcd.org outage, which cost readers a whole morning.
		assert.equal(res.blocked, false);
		assert.equal(res.blockingSources.length, 0);
		assert.deepEqual(
			res.degradedSources.map((x) => x.sourceKey),
			["cbwcd-events"],
		);
	});

	test("a blocking source failing still holds the brief", () => {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			if (key === "nws-alerts") {
				populateSource(db, key, {
					runStatus: "failure",
					errorMessage: "HTTP 503",
				});
			} else {
				populateSource(db, key);
			}
		}
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.blocked, true);
		assert.deepEqual(
			res.blockingSources.map((x) => x.sourceKey),
			["nws-alerts"],
		);
		assert.equal(res.degradedSources.length, 0);
	});

	test("every optional source can fail at once without blocking", () => {
		const db = openDb(":memory:");
		const optional: readonly string[] = OPTIONAL_PREREQUISITE_SOURCES;
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			populateSource(
				db,
				key,
				optional.includes(key)
					? { runStatus: "failure", errorMessage: "down" }
					: {},
			);
		}
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.blocked, false);
		assert.equal(
			res.degradedSources.length,
			OPTIONAL_PREREQUISITE_SOURCES.length,
		);
	});

	test("fails in partial-success-then-failure case (document saved but scrape run failed)", () => {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			if (key === "nws-forecast") {
				populateSource(db, key, {
					runStatus: "failure",
					docFetchedAt: "2026-08-17T12:52:00.000Z",
					errorMessage: "SyntaxError",
				});
			} else {
				populateSource(db, key);
			}
		}
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.fresh, false);
		assert.equal(res.staleSources.length, 1);
		assert.equal(res.staleSources[0].sourceKey, "nws-forecast");
		assert.match(res.staleSources[0].reason, /latest scrape run failed/);
	});

	test("fails when scrape run is in-flight (running)", () => {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			if (key === "cvusd-board") {
				populateSource(db, key, { runStatus: "running" });
			} else {
				populateSource(db, key);
			}
		}
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.fresh, false);
		assert.equal(res.staleSources.length, 1);
		assert.equal(res.staleSources[0].sourceKey, "cvusd-board");
		assert.match(res.staleSources[0].reason, /in progress/);
	});

	test("fails when scrape run is from yesterday", () => {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			if (key === "sbclib-events") {
				populateSource(db, key, {
					runFinishedAt: "2026-08-16T12:55:00.000Z",
					docFetchedAt: "2026-08-16T12:55:00.000Z",
				});
			} else {
				populateSource(db, key);
			}
		}
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.fresh, false);
		assert.equal(res.staleSources.length, 1);
		assert.equal(res.staleSources[0].sourceKey, "sbclib-events");
		assert.match(res.staleSources[0].reason, /expected 2026-08-17/);
	});

	test("fails when a source has no scrape run recorded", () => {
		const db = openDb(":memory:");
		for (const key of DAILY_BRIEF_PREREQUISITE_SOURCES) {
			if (key !== "yanksair-events") {
				populateSource(db, key);
			}
		}
		const res = assertPrerequisitesFresh(db, NOW);
		assert.equal(res.fresh, false);
		assert.equal(res.staleSources.length, 1);
		assert.equal(res.staleSources[0].sourceKey, "yanksair-events");
		assert.match(res.staleSources[0].reason, /no scrape run recorded/);
	});
});

describe("headlines elsewhere deduplication and selection", () => {
	test("dedup tokenisation survives accents and differing spellings", () => {
		// \w is ASCII-only: "José" tokenised as "jos", so an accented headline
		// and its unaccented twin stopped looking like the same story. The case
		// this dedup exists for is two papers writing up one event, and they do
		// not agree on diacritics.
		const accented = titleTokens("José Hernández to open bakery on Central");
		const ascii = titleTokens("Jose Hernandez to open bakery on Central");
		assert.ok(accented.has("hernandez"));
		assert.ok(!accented.has("hern"));
		assert.equal(jaccardSimilarity(accented, ascii), 1);
	});

	test("jaccardSimilarity computes overlap on title token sets", () => {
		const t1 = titleTokens(
			"7-Eleven, gas station, car wash to replace Corner Bar area",
		);
		const t2 = titleTokens(
			"7-Eleven, gas station, car wash to replace Corner Bar area in Chino",
		);
		const t3 = titleTokens(
			"Ontario airport reports record passenger travel numbers",
		);

		const sim12 = jaccardSimilarity(t1, t2);
		const sim13 = jaccardSimilarity(t1, t3);

		assert.ok(sim12 >= 0.6, `expected >= 0.6, got ${sim12}`);
		assert.ok(sim13 < 0.2, `expected < 0.2, got ${sim13}`);
	});

	test("checkHeadlinesFreshness evaluates ToS status and scrape run age", () => {
		const db = openDb(":memory:");
		assert.equal(HEADLINES_SOURCES.length, 8);

		// Without any scrape runs recorded
		const freshMap1 = checkHeadlinesFreshness(db, NOW);
		assert.equal(freshMap1["quest-news"].isFresh, false);
		assert.equal(freshMap1["dailybulletin-news"].isFresh, false);

		// Populate successful scrape runs
		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, documents_count, items_count)
				 VALUES (?, ?, ?, 'success', 1, 1)`,
			)
			.run(
				"quest-news",
				"2026-08-15T07:50:00.000Z",
				"2026-08-15T08:00:00.000Z",
			);

		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, documents_count, items_count)
				 VALUES (?, ?, ?, 'success', 1, 1)`,
			)
			.run(
				"dailybulletin-news",
				"2026-08-17T05:50:00.000Z",
				"2026-08-17T06:00:00.000Z",
			);

		const freshMap2 = checkHeadlinesFreshness(db, NOW);
		assert.equal(freshMap2["quest-news"].isFresh, true);
		assert.equal(freshMap2["dailybulletin-news"].isFresh, true);
	});

	test("a ToS hold outranks a perfectly fresh scrape run", () => {
		// The terms, not the scrape, decide whether the outlet may be linked at
		// all. A hold that a successful scrape could override would let a brief
		// keep citing a publisher whose terms drifted out from under us.
		const db = openDb(":memory:");
		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, documents_count, items_count)
				 VALUES (?, ?, ?, 'success', 1, 1)`,
			)
			.run(
				"dailybulletin-news",
				"2026-08-17T05:50:00.000Z",
				"2026-08-17T06:00:00.000Z",
			);
		db.setSourceTosHold("dailybulletin-news", {
			reason: "terms_hash_drift",
			checkedAt: "2026-08-17T04:00:00.000Z",
		});

		const freshness = checkHeadlinesFreshness(db, NOW);
		assert.equal(freshness["dailybulletin-news"].isFresh, false);
		assert.equal(freshness["dailybulletin-news"].tosStatus, "held");
		assert.equal(
			freshness["dailybulletin-news"].heldReason,
			"terms_hash_drift",
		);
		// The run itself is still reported, so an operator can see it succeeded.
		assert.equal(freshness["dailybulletin-news"].status, "success");
	});

	test("a failed or in-flight scrape run is never fresh", () => {
		const db = openDb(":memory:");
		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, error_message, documents_count, items_count)
				 VALUES (?, ?, ?, 'failure', 'HTTP 503', 0, 0)`,
			)
			.run(
				"quest-news",
				"2026-08-17T05:50:00.000Z",
				"2026-08-17T06:00:00.000Z",
			);
		db.raw
			.prepare(
				`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, documents_count, items_count)
				 VALUES (?, ?, NULL, 'running', 0, 0)`,
			)
			.run("dailybulletin-news", "2026-08-17T05:50:00.000Z");

		const freshness = checkHeadlinesFreshness(db, NOW);
		assert.equal(freshness["quest-news"].isFresh, false);
		assert.match(freshness["quest-news"].heldReason ?? "", /HTTP 503/);
		assert.equal(freshness["dailybulletin-news"].isFresh, false);
		assert.equal(
			freshness["dailybulletin-news"].heldReason,
			"scrape run in progress",
		);
	});

	test("each outlet is judged stale on its own publishing cadence", () => {
		// Quest News is a weekly and the Daily Bulletin is scraped for daily news, so one
		// staleness threshold cannot serve both. This run is ~31h old: fine for
		// the weekly's 8-day window, well past the daily's 26h one.
		const db = openDb(":memory:");
		for (const key of HEADLINES_SOURCES) {
			db.raw
				.prepare(
					`INSERT INTO scrape_runs (source_key, started_at, finished_at, status, documents_count, items_count)
					 VALUES (?, ?, ?, 'success', 1, 1)`,
				)
				.run(key, "2026-08-16T05:50:00.000Z", "2026-08-16T06:00:00.000Z");
		}

		const freshness = checkHeadlinesFreshness(db, NOW);
		assert.equal(freshness["quest-news"].isFresh, true);
		assert.equal(freshness["dailybulletin-news"].isFresh, false);
		assert.match(
			freshness["dailybulletin-news"].heldReason ?? "",
			/stale scrape run \(31\.1h old, max 26h\)/,
		);
	});

	test("selectHeadlinesElsewhere enforces recency, deduplication precedence, and capping", () => {
		const rows: ItemRow[] = [
			// 1. Champion article (local commercial dev)
			item({
				source_key: "champion-news",
				source_url:
					"https://www.championnewspapers.com/community_news/article_c053f101-5e05-4709-9c2c-2cd72cda7c5e.html",
				title: "7-Eleven, gas station, car wash to replace Corner Bar area",
				body: "Evergreen Devco will propose a 7-Eleven on Central Avenue for Chino Planning Commission consideration.",
				occurred_at: "2026-08-15T00:00:00.000Z",
				meta: JSON.stringify({
					outlet: "The Champion",
					city: "Chino",
					chinoRelevant: true,
				}),
			}),
			// 2. Daily Bulletin duplicate of the same story
			item({
				source_key: "dailybulletin-news",
				source_url:
					"https://www.dailybulletin.com/2026/08/15/7-eleven-gas-station-car-wash-to-replace-corner-bar-area/",
				title:
					"7-Eleven, gas station, car wash to replace Corner Bar area in Chino",
				body: "Evergreen Devco will propose a 7-Eleven on Central Avenue.",
				occurred_at: "2026-08-15T12:00:00.000Z",
				meta: JSON.stringify({
					outlet: "Daily Bulletin",
					city: "Chino",
					chinoRelevant: true,
				}),
			}),
			// 3. Daily Bulletin public figure story (Sonja Shaw)
			item({
				source_key: "dailybulletin-news",
				source_url:
					"https://www.dailybulletin.com/2026/08/16/chino-valleys-sonja-shaw-rides-anger-over-covid-rules-to-bid-for-state-superintendent/",
				title:
					"Chino Valley's Sonja Shaw rides anger over COVID rules to bid for state superintendent",
				body: "Chino Valley school board president Sonja Shaw launched her campaign.",
				occurred_at: "2026-08-16T15:00:00.000Z",
				meta: JSON.stringify({
					outlet: "Daily Bulletin",
					city: "Chino",
					chinoRelevant: true,
				}),
			}),
			// 4. Ineligible crime story
			item({
				source_key: "dailybulletin-news",
				source_url:
					"https://www.dailybulletin.com/2026/08/16/suspect-arrested-after-burglary-in-chino/",
				title: "Suspect arrested after commercial burglary in Chino",
				body: "Police arrested a suspect.",
				occurred_at: "2026-08-16T16:00:00.000Z",
				meta: JSON.stringify({
					outlet: "Daily Bulletin",
					city: "Chino",
					chinoRelevant: true,
				}),
			}),
		];

		const freshness = {
			"champion-news": {
				isFresh: true,
				status: "success" as const,
				finishedAt: "2026-08-15T08:00:00.000Z",
				tosStatus: "enabled" as const,
			},
			"dailybulletin-news": {
				isFresh: true,
				status: "success" as const,
				finishedAt: "2026-08-17T06:00:00.000Z",
				tosStatus: "enabled" as const,
			},
		};

		const selected = selectHeadlinesElsewhere(rows, freshness, NOW);

		// Crime story must be dropped
		// Duplicate story must keep Champion version over Daily Bulletin
		assert.equal(selected.length, 2);
		assert.equal(selected[0].source_key, "dailybulletin-news"); // newer occurred_at
		assert.equal(selected[1].source_key, "champion-news"); // dedupe kept Champion
	});

	// Helper for the window/cap tests below: a policy-clean, locally relevant
	// Champion story that differs enough from its siblings to survive dedup.
	function headline(over: Partial<ItemRow>): ItemRow {
		// The URL has to belong to the outlet the row claims: selection now
		// rejects a row whose host or path shape is not that outlet's own, so a
		// source_key override has to bring a matching URL with it.
		const sourceKey = over.source_key ?? "champion-news";
		return item({
			source_key: sourceKey,
			source_url:
				sourceKey === "dailybulletin-news"
					? `https://www.dailybulletin.com/2026/08/16/chino-story-${seq}/`
					: `https://www.championnewspapers.com/news/article_${seq}.html`,
			title: "Chino Planning Commission approves Central Avenue plan",
			body: "The project heads to Chino City Council next month.",
			occurred_at: "2026-08-16T00:00:00.000Z",
			meta: JSON.stringify({ outlet: "The Champion", city: "Chino" }),
			...over,
		});
	}

	const FRESH = {
		"champion-news": {
			isFresh: true,
			status: "success" as const,
			finishedAt: "2026-08-17T00:00:00.000Z",
			tosStatus: "enabled" as const,
		},
		"dailybulletin-news": {
			isFresh: true,
			status: "success" as const,
			finishedAt: "2026-08-17T06:00:00.000Z",
			tosStatus: "enabled" as const,
		},
	};

	test("selectHeadlinesElsewhere drops outlets whose scrape is not fresh", () => {
		const rows = [headline({}), headline({ source_key: "dailybulletin-news" })];

		const selected = selectHeadlinesElsewhere(
			rows,
			{
				...FRESH,
				"champion-news": { ...FRESH["champion-news"], isFresh: false },
			},
			NOW,
		);

		assert.equal(selected.length, 1);
		assert.equal(selected[0].source_key, "dailybulletin-news");
	});

	test("selectHeadlinesElsewhere enforces the per-outlet publishing window", () => {
		// The Champion is weekly (7 days); the Daily Bulletin is daily (48h).
		const rows = [
			headline({ occurred_at: "2026-08-12T00:00:00.000Z" }), // 5 days: in
			headline({ occurred_at: "2026-08-05T00:00:00.000Z" }), // 12 days: out
			headline({
				source_key: "dailybulletin-news",
				source_url: "https://www.dailybulletin.com/2026/08/16/recent/",
				title: "Chino Hills council reviews Peyton Drive repaving",
				occurred_at: "2026-08-16T00:00:00.000Z", // 37h: in
			}),
			headline({
				source_key: "dailybulletin-news",
				source_url: "https://www.dailybulletin.com/2026/08/13/older/",
				title: "Chino library expands weekend hours at Schaefer Avenue",
				occurred_at: "2026-08-13T00:00:00.000Z", // 4 days: out
			}),
		];

		const selected = selectHeadlinesElsewhere(rows, FRESH, NOW);
		assert.deepEqual(
			selected.map((r) => r.occurred_at),
			["2026-08-16T00:00:00.000Z", "2026-08-12T00:00:00.000Z"],
		);
	});

	test("selectHeadlinesElsewhere does not re-link what the previous brief carried", () => {
		const rows = [
			headline({
				source_key: "dailybulletin-news",
				source_url: "https://www.dailybulletin.com/2026/08/16/after/",
				title: "Chino Hills council reviews Peyton Drive repaving",
				occurred_at: "2026-08-16T18:00:00.000Z",
			}),
			headline({
				source_key: "dailybulletin-news",
				source_url: "https://www.dailybulletin.com/2026/08/16/before/",
				title: "Chino library expands weekend hours at Schaefer Avenue",
				occurred_at: "2026-08-16T06:00:00.000Z",
			}),
		];

		const selected = selectHeadlinesElsewhere(
			rows,
			FRESH,
			NOW,
			"2026-08-16T12:00:00.000Z",
		);

		assert.equal(selected.length, 1);
		assert.match(selected[0].source_url, /after/);
	});

	test("selectHeadlinesElsewhere caps at 5 total and 3 per outlet", () => {
		const titles = [
			"Chino Planning Commission approves Central Avenue plan",
			"Chino Hills opens English Springs Park splash pad",
			"Chino Valley Fire District adds Ramona Avenue engine",
			"Chino Town Square lands grocery anchor tenant",
			"Chino Airport runway resurfacing begins in September",
			"Chino Hills library extends Peyton Drive branch hours",
		];
		// The Daily Bulletin rows need their own stories: a title that only
		// appends a word to a Champion title is the same story to the dedup
		// step, and a fixture that leans on dedup is not testing the caps.
		const bulletinTitles = [
			"Chino council weighs Pipeline Avenue warehouse appeal",
			"Chino Hills trims Grand Avenue median watering",
			"Chino Valley Unified adds bus route to Boys Republic",
			"Chino Hills State Park reopens its canyon trailhead",
			"Chino fair board picks September carnival dates",
			"Chino Hills seeks bids for Los Serranos sidewalk gaps",
		];
		const rows = titles.flatMap((title, i) => [
			headline({ title, occurred_at: `2026-08-1${i % 6}T00:00:00.000Z` }),
			headline({
				source_key: "dailybulletin-news",
				source_url: `https://www.dailybulletin.com/2026/08/16/story-${i}/`,
				title: bulletinTitles[i],
				occurred_at: "2026-08-16T00:00:00.000Z",
			}),
		]);

		const selected = selectHeadlinesElsewhere(rows, FRESH, NOW);

		assert.equal(selected.length, 5);
		for (const key of HEADLINES_SOURCES) {
			assert.ok(
				selected.filter((r) => r.source_key === key).length <= 3,
				`${key} exceeded its per-outlet cap`,
			);
		}
	});

	test("selectHeadlinesElsewhere dedup precedence follows dedupRank, not just champion-first", () => {
		// The Champion (dedupRank 0) must still beat NBC4 (dedupRank 5) on a
		// shared story, and a student paper (Quest News, dedupRank 2) must also
		// beat NBC4 — dedupRank has to generalize past the old two-outlet
		// champion-vs-everyone-else boolean.
		const champion = item({
			source_key: "champion-news",
			source_url:
				"https://www.championnewspapers.com/news/article_deadbee1.html",
			title: "Chino Hills council approves Peyton Drive repaving contract",
			body: "The council voted 4-1 to approve the repaving contract.",
			occurred_at: "2026-08-16T12:00:00.000Z",
			meta: JSON.stringify({ outlet: "The Champion" }),
		});
		const nbc4DupeOfChampion = item({
			source_key: "nbc4-news",
			source_url:
				"https://www.nbclosangeles.com/news/local/peyton-drive-repaving/1/",
			title: "Chino Hills council approves Peyton Drive repaving contract deal",
			body: "Council members voted to move forward with the repaving contract.",
			occurred_at: "2026-08-16T14:00:00.000Z",
			meta: JSON.stringify({
				outlet: "NBC4 Los Angeles",
				chinoKeyword: "Chino Hills",
			}),
		});
		const quest = item({
			source_key: "quest-news",
			source_url: "https://dalquestnews.org/2026/08/16/football-opener/",
			title:
				"Don Lugo football opens season with home win over Ayala High School",
			body: "The team won its season opener at home.",
			occurred_at: "2026-08-16T02:00:00.000Z",
			meta: JSON.stringify({ outlet: "Quest News", city: "Chino" }),
		});
		const nbc4DupeOfQuest = item({
			source_key: "nbc4-news",
			source_url:
				"https://www.nbclosangeles.com/sports/local/don-lugo-football/2/",
			title:
				"Don Lugo football opens season with home win over Ayala High School Bulldogs",
			body: "Don Lugo opened its season with a home win.",
			occurred_at: "2026-08-16T04:00:00.000Z",
			meta: JSON.stringify({
				outlet: "NBC4 Los Angeles",
				chinoKeyword: "Chino",
			}),
		});

		const freshness = {
			...FRESH,
			"quest-news": {
				isFresh: true,
				status: "success" as const,
				finishedAt: "2026-08-17T00:00:00.000Z",
				tosStatus: "enabled" as const,
			},
			"nbc4-news": {
				isFresh: true,
				status: "success" as const,
				finishedAt: "2026-08-17T00:00:00.000Z",
				tosStatus: "enabled" as const,
			},
		};

		const selected = selectHeadlinesElsewhere(
			[champion, nbc4DupeOfChampion, quest, nbc4DupeOfQuest],
			freshness,
			NOW,
		);

		assert.equal(selected.length, 2);
		assert.ok(selected.some((r) => r.source_key === "champion-news"));
		assert.ok(selected.some((r) => r.source_key === "quest-news"));
		assert.ok(!selected.some((r) => r.source_key === "nbc4-news"));
	});

	test("an invalid row never takes a capped slot from a publishable article", () => {
		// Genuine contention: 3 Daily Bulletin stories (that outlet's cap) plus 3
		// Champion stories is 6 candidates for 5 total slots. Add the 2026-08-22
		// tag archive as the newest row of all and the harm is exact — refused
		// only at render time it takes slot 1, and the brief ships 4 stories
		// where 5 were available.
		const tagArchive = headline({
			source_key: "dailybulletin-news",
			source_url: "https://www.dailybulletin.com/tag/high-school-football/",
			title: "high school football",
			body: null,
			occurred_at: "2026-08-17T09:00:00.000Z",
			meta: JSON.stringify({ outlet: "Daily Bulletin", city: "Chino" }),
		});
		const bulletin = [
			"Chino council approves Central Avenue repaving contract",
			"Chino Hills extends its summer library hours through September",
			"Chino Planning Commission reviews a Schaefer Avenue proposal",
		].map((title, i) =>
			headline({
				source_key: "dailybulletin-news",
				title,
				body: `${title}, the city said.`,
				occurred_at: `2026-08-17T0${6 - i}:00:00.000Z`,
				meta: JSON.stringify({ outlet: "Daily Bulletin", city: "Chino" }),
			}),
		);
		const champion = [
			"Chino Hills approves a new park maintenance agreement",
			"Chino updates the downtown sign code for awnings",
			"Chino Hills water district sets its autumn compost giveaway",
		].map((title, i) =>
			headline({
				title,
				body: `${title}, according to the agenda.`,
				occurred_at: `2026-08-16T0${3 - i}:00:00.000Z`,
			}),
		);

		const notes: string[] = [];
		const selected = selectHeadlinesElsewhere(
			[tagArchive, ...bulletin, ...champion],
			FRESH,
			NOW,
			null,
			notes,
		);

		assert.ok(!selected.some((r) => r.source_url.includes("/tag/")));
		assert.ok(notes.some((n) => n.includes("non-article URL skipped")));
		// Five slots, five stories — the archive's slot went to an article
		// rather than going unused.
		assert.equal(selected.length, 5);
		assert.equal(
			selected.filter((r) => r.source_key === "dailybulletin-news").length,
			3,
		);
		assert.equal(
			selected.filter((r) => r.source_key === "champion-news").length,
			2,
		);
	});

	test("an already-run story is demoted to its own section, not dropped", () => {
		const carried = headline({
			title: "Chino divided on permitting wall murals",
			body: "The council voted 3-2 on July 7.",
			occurred_at: "2026-08-15T00:00:00.000Z",
		});
		const fresh = headline({
			title: "Chino Hills approves a park maintenance agreement",
			body: "The agreement runs three years.",
			occurred_at: "2026-08-16T00:00:00.000Z",
		});

		const inputs: BriefInputs = {
			forecast: [],
			nwsAlerts: [],
			fire: [],
			calendarEvents: [],
			agendaItems: [],
			cvusdEvents: [],
			licenseEvents: [],
			headlines: [carried, fresh],
			headlinesFreshness: FRESH,
			alreadyCarriedUrls: new Set([carried.source_url]),
			publishedPosts: [],
			prevBriefPublishedAt: null,
		};

		const { post } = assembleBrief(inputs, NOW);

		assert.ok(post.bodyMd.includes("## In the local press"));
		assert.ok(post.bodyMd.includes("## Still in the local press this week"));
		// Demoted, not dropped: the story is still linked and still attributed.
		assert.ok(post.bodyMd.includes("wall murals"));
		assert.ok(post.attributions?.includes(carried.source_url));
		// And it sits below the fresh section, not above it.
		assert.ok(
			post.bodyMd.indexOf("## In the local press") <
				post.bodyMd.indexOf("## Still in the local press this week"),
		);
	});

	test("a week where everything has already run renders only the Still-in list", () => {
		const a = headline({
			title: "Chino divided on permitting wall murals",
			occurred_at: "2026-08-15T00:00:00.000Z",
		});
		const b = headline({
			title: "Chino Hills approves a park maintenance agreement",
			occurred_at: "2026-08-14T00:00:00.000Z",
		});

		const inputs: BriefInputs = {
			forecast: [],
			nwsAlerts: [],
			fire: [],
			calendarEvents: [],
			agendaItems: [],
			cvusdEvents: [],
			licenseEvents: [],
			headlines: [a, b],
			headlinesFreshness: FRESH,
			alreadyCarriedUrls: new Set([a.source_url, b.source_url]),
			publishedPosts: [],
			prevBriefPublishedAt: null,
		};

		const { post } = assembleBrief(inputs, NOW);

		// The empty heading is omitted entirely, per the conditional-section
		// rule the rest of the brief follows.
		assert.ok(!post.bodyMd.includes("## In the local press"));
		assert.ok(post.bodyMd.includes("## Still in the local press this week"));
		// A morning carrying only already-run stories still has something to
		// read, so it must not claim to be quiet.
		assert.ok(!post.bodyMd.includes("A quiet morning"));
	});

	test("unseen headlines claim the capped slots before already-run ones", () => {
		// Six eligible Champion stories for a per-outlet cap of 3, with the three
		// OLDEST unseen — so a selection that ignored what ran before would take
		// the three newest, all of them repeats, and the fresh section would be
		// empty on a morning that had three new stories to show.
		// Titles differ enough to survive the 0.6 Jaccard dedup — near-identical
		// ones collapse into each other and the caps never come into play.
		const rows = [
			...[
				"Chino council approves the Central Avenue repaving contract",
				"Planning Commission reviews a Schaefer Avenue fuel proposal",
				"Chino Hills extends summer library hours through September",
			].map((title, i) =>
				headline({ title, occurred_at: `2026-08-16T0${9 - i}:00:00.000Z` }),
			),
			...[
				"Chino approves an update to the downtown awning sign code",
				"County takes over administration of block grants for Chino",
				"Chino Hills sets an autumn compost giveaway at the water yard",
			].map((title, i) =>
				headline({ title, occurred_at: `2026-08-15T0${3 - i}:00:00.000Z` }),
			),
		];
		const carried = new Set(rows.slice(0, 3).map((r) => r.source_url));

		const selected = selectHeadlinesElsewhere(
			rows,
			FRESH,
			NOW,
			null,
			[],
			carried,
		);

		assert.equal(selected.length, 3);
		assert.ok(
			selected.every((r) => !carried.has(r.source_url)),
			"the three unseen stories took all three slots",
		);
	});

	test("already-run stories still fill the section on a quiet week", () => {
		// Only two eligible stories and both have run. Dropping them would empty
		// the section six mornings in seven, which is why this demotes instead.
		const rows = [
			headline({ title: "Chino council approves the Central Avenue plan" }),
			headline({ title: "Chino Hills extends its summer library hours" }),
		];
		const carried = new Set(rows.map((r) => r.source_url));

		const selected = selectHeadlinesElsewhere(
			rows,
			FRESH,
			NOW,
			null,
			[],
			carried,
		);

		assert.equal(selected.length, 2);
	});

	test("selectHeadlinesElsewhere caps a student paper at its maxPerBrief (2), not the outlet default of 3", () => {
		const rows = [
			item({
				source_key: "quest-news",
				source_url: "https://dalquestnews.org/2026/08/16/story-a/",
				title: "Chino students showcase robotics project at regional fair",
				occurred_at: "2026-08-16T00:00:00.000Z",
				meta: JSON.stringify({ outlet: "Quest News", city: "Chino" }),
			}),
			item({
				source_key: "quest-news",
				source_url: "https://dalquestnews.org/2026/08/16/story-b/",
				title: "Chino students debut new marching band field show",
				occurred_at: "2026-08-16T01:00:00.000Z",
				meta: JSON.stringify({ outlet: "Quest News", city: "Chino" }),
			}),
			item({
				source_key: "quest-news",
				source_url: "https://dalquestnews.org/2026/08/16/story-c/",
				title: "Chino students take first place in yearbook design contest",
				occurred_at: "2026-08-16T02:00:00.000Z",
				meta: JSON.stringify({ outlet: "Quest News", city: "Chino" }),
			}),
		];
		const freshness = {
			...FRESH,
			"quest-news": {
				isFresh: true,
				status: "success" as const,
				finishedAt: "2026-08-17T00:00:00.000Z",
				tosStatus: "enabled" as const,
			},
		};

		const selected = selectHeadlinesElsewhere(rows, freshness, NOW);

		assert.equal(
			selected.filter((r) => r.source_key === "quest-news").length,
			2,
		);
	});

	test("assembleBrief renders safe semantic HTML and attributions frontmatter", () => {
		const emptyForecast: ItemRow[] = [
			item({
				source_key: "nws-forecast",
				external_id: "SGX:2026-08-17T13:00:00Z",
				occurred_at: "2026-08-17T13:00:00.000Z",
				body: "Sunny, high 88.",
				meta: JSON.stringify({
					city: "Chino",
					periodName: "Today",
					isDaytime: true,
				}),
			}),
		];

		const headlinesRow = item({
			source_key: "champion-news",
			source_url:
				"https://www.championnewspapers.com/community_news/article_c053f101-5e05-4709-9c2c-2cd72cda7c5e.html",
			title: '7-Eleven & "Gas Station" to replace Corner Bar',
			body: "Evergreen Devco will propose a 7-Eleven on Central Avenue.",
			occurred_at: "2026-08-15T00:00:00.000Z",
			meta: JSON.stringify({
				outlet: "The Champion",
				city: "Chino",
				chinoRelevant: true,
			}),
		});

		const inputs: BriefInputs = {
			forecast: emptyForecast,
			nwsAlerts: [],
			fire: [],
			calendarEvents: [],
			agendaItems: [],
			cvusdEvents: [],
			licenseEvents: [],
			headlines: [headlinesRow],
			headlinesFreshness: {
				"champion-news": {
					isFresh: true,
					status: "success",
					finishedAt: "2026-08-15T08:00:00.000Z",
					tosStatus: "enabled",
				},
			},
			publishedPosts: [],
			prevBriefPublishedAt: null,
		};

		const { post } = assembleBrief(inputs, NOW);

		// Verified: Sources does NOT contain secondary press URL
		assert.ok(!post.sources.includes(headlinesRow.source_url));
		// Verified: Attributions DOES contain secondary press URL
		assert.ok(post.attributions?.includes(headlinesRow.source_url));

		// Verified: the heading is markdown like every other section's, and the
		// list is raw HTML carrying the attribution link class
		assert.ok(post.bodyMd.includes("## In the local press"));
		assert.ok(post.bodyMd.includes('<ul class="headlines-elsewhere">'));
		assert.ok(post.bodyMd.includes('<a class="headline-link"'));
		assert.ok(
			post.bodyMd.includes(
				"7-Eleven &amp; &quot;Gas Station&quot; to replace Corner Bar",
			),
		);
		assert.ok(post.bodyMd.includes("(The Champion)"));

		// Post rendering verification
		const rendered = renderPostFile(post, "2026-08-17T13:05:00.000Z");
		assert.ok(rendered.includes("attributions:"));
		assert.ok(rendered.includes(headlinesRow.source_url));
	});

	test("assembleBrief refuses a headline URL outside the outlet's own hosts", () => {
		// A look-alike host: "championnewspapers.com" appears in it, but it is not
		// the outlet. A substring check would have let this through to a reader.
		const impostor = item({
			source_key: "champion-news",
			source_url:
				"https://www.championnewspapers.com.evil.example/community_news/article_dead.html",
			title: "Chino Planning Commission approves Central Avenue plan",
			body: "The project heads to Chino City Council next month.",
			occurred_at: "2026-08-16T00:00:00.000Z",
			meta: JSON.stringify({ outlet: "The Champion", city: "Chino" }),
		});

		const inputs: BriefInputs = {
			forecast: [],
			nwsAlerts: [],
			fire: [],
			calendarEvents: [],
			agendaItems: [],
			cvusdEvents: [],
			licenseEvents: [],
			headlines: [impostor],
			headlinesFreshness: FRESH,
			publishedPosts: [],
			prevBriefPublishedAt: null,
		};

		const { post, notes } = assembleBrief(inputs, NOW);

		assert.ok(!post.bodyMd.includes("evil.example"));
		assert.ok(!post.bodyMd.includes("In the local press"));
		assert.equal(post.attributions, undefined);
		assert.ok(notes.some((n) => n.includes("off-allowlist URL skipped")));
		// With nothing else to report, the empty section must not suppress the
		// quiet-morning line.
		assert.ok(post.bodyMd.includes("A quiet morning"));
	});

	test("assembleBrief refuses a headline URL that is not an article path", () => {
		// The outlet's own host, so the allowlist passes it — but a tag archive
		// is not a story. This is what reached the front page on 2026-08-22: a
		// stub permalink 301'd onto /tag/high-school-football/, and the archive's
		// <head> became a headline with no teaser and a timestamp that refreshed
		// itself daily. Caught at ingest now; this is the second gate.
		const tagArchive = item({
			source_key: "dailybulletin-news",
			source_url: "https://www.dailybulletin.com/tag/high-school-football/",
			title: "high school football",
			body: null,
			occurred_at: "2026-08-16T00:00:00.000Z",
			meta: JSON.stringify({ outlet: "Daily Bulletin", city: "Chino" }),
		});

		const inputs: BriefInputs = {
			forecast: [],
			nwsAlerts: [],
			fire: [],
			calendarEvents: [],
			agendaItems: [],
			cvusdEvents: [],
			licenseEvents: [],
			headlines: [tagArchive],
			headlinesFreshness: FRESH,
			publishedPosts: [],
			prevBriefPublishedAt: null,
		};

		const { post, notes } = assembleBrief(inputs, NOW);

		assert.ok(!post.bodyMd.includes("high school football"));
		assert.ok(!post.bodyMd.includes("In the local press"));
		assert.equal(post.attributions, undefined);
		assert.ok(notes.some((n) => n.includes("non-article URL skipped")));
	});
});

describe("renderWeatherLine", () => {
	const link = (label: string, url: string) => `[${label}](${url})`;

	function city(
		name: string,
		high: number,
		low: number,
		dayCond = "Sunny",
		nightCond = "Mostly Clear",
	): CityForecast {
		return {
			city: name,
			sourceUrl: `https://forecast.weather.gov/${name}`,
			periods: [
				{
					name: "Today",
					body: "",
					isDaytime: true,
					temperature: high,
					shortForecast: dayCond,
				},
				{
					name: "Tonight",
					body: "",
					isDaytime: false,
					temperature: low,
					shortForecast: nightCond,
				},
			],
		};
	}

	test("states a shared condition once and splits only the numbers", () => {
		const line = renderWeatherLine(
			[city("Chino", 95, 69), city("Chino Hills", 90, 65)],
			link,
		);
		assert.equal(
			line,
			'<span class="wx wx--clear" aria-hidden="true"></span> ' +
				"Sunny today, high 95 in Chino and 90 in Chino Hills; mostly clear overnight, lows 69 and 65. " +
				"(NWS: [Chino](https://forecast.weather.gov/Chino) · [Chino Hills](https://forecast.weather.gov/Chino Hills))",
		);
	});

	test("names each city when the conditions actually differ", () => {
		const line = renderWeatherLine(
			[
				city("Chino", 95, 69),
				city("Chino Hills", 90, 65, "Patchy Fog then Sunny"),
			],
			link,
		);
		assert.ok(line?.includes("**Chino**: sunny, 95/69"));
		assert.ok(line?.includes("**Chino Hills**: patchy fog then sunny, 90/65"));
	});

	test("every city keeps its own NWS link, so provenance stays unambiguous", () => {
		const line = renderWeatherLine(
			[city("Chino", 95, 69), city("Chino Hills", 90, 65)],
			link,
		);
		assert.ok(line?.includes("https://forecast.weather.gov/Chino)"));
		assert.ok(line?.includes("https://forecast.weather.gov/Chino Hills)"));
	});

	test("a single city reads 'low', not 'lows'", () => {
		const line = renderWeatherLine([city("Chino", 95, 69)], link);
		assert.ok(line?.includes("low 69"));
		assert.ok(!line?.includes("lows"));
	});

	test("returns null rather than guess when a period is missing", () => {
		// Half a forecast condensed into one line would silently drop the
		// overnight low; the caller falls back to the full forecast text.
		const partial = city("Chino", 95, 69);
		partial.periods = [partial.periods[0]];
		assert.equal(renderWeatherLine([partial], link), null);
		assert.equal(renderWeatherLine([], link), null);
	});

	test("returns null when the structured temperature is absent", () => {
		const noTemp = city("Chino", 95, 69);
		noTemp.periods[1].temperature = null;
		assert.equal(renderWeatherLine([noTemp], link), null);
	});
});

describe("brief section order", () => {
	test("press leads the reading, weather sits just above the calendar", () => {
		// The order is an editorial decision, not an accident of how
		// assembleBrief happens to be written, so it gets pinned here:
		// alerts -> fire -> press -> record -> weather -> today.
		const forecast = [
			forecastItem({
				city: "Chino",
				periodName: "Today",
				isDaytime: true,
				occurred_at: "2026-08-17T13:00:00.000Z",
				external_id: "grid:chino:day",
				body: "Sunny, high near 95.",
				temperature: 95,
				shortForecast: "Sunny",
			}),
			forecastItem({
				city: "Chino",
				periodName: "Tonight",
				isDaytime: false,
				occurred_at: "2026-08-17T13:00:00.000Z",
				external_id: "grid:chino:night",
				body: "Mostly clear, low around 69.",
				temperature: 69,
				shortForecast: "Mostly Clear",
			}),
		];

		const press = item({
			source_key: "champion-news",
			source_url:
				"https://www.championnewspapers.com/community_news/article_aaaaaaaa-0000-0000-0000-000000000000.html",
			title: "Chino divided on permitting wall murals",
			body: "In a rare split decision, the council voted 3-2.",
			occurred_at: "2026-08-15T00:00:00.000Z",
			meta: JSON.stringify({
				outlet: "The Champion",
				city: "Chino",
				chinoRelevant: true,
			}),
		});

		const fire = item({
			source_key: "sbcfire-news",
			source_url: "https://sbcfire.org/news/structure-fire",
			title: "Crews knock down structure fire on Riverside Drive",
			occurred_at: "2026-08-17T09:00:00.000Z",
			// sbcfire-news is a county-wide feed; only Chino-relevant items run.
			meta: JSON.stringify({ chinoRelevant: true }),
		});

		const inputs: BriefInputs = {
			...emptyInputs(),
			forecast,
			fire: [fire],
			headlines: [press],
			headlinesFreshness: {
				"champion-news": {
					isFresh: true,
					status: "success",
					finishedAt: "2026-08-15T08:00:00.000Z",
					tosStatus: "enabled",
				},
			},
		};

		const { post } = assembleBrief(inputs, NOW);
		const md = post.bodyMd;

		const fireAt = md.indexOf("## Fire & safety");
		const pressAt = md.indexOf("## In the local press");
		const weatherAt = md.indexOf("Sunny today, high 95");

		assert.ok(fireAt >= 0 && pressAt >= 0 && weatherAt >= 0);
		// Anything time-critical still outranks a newspaper story.
		assert.ok(fireAt < pressAt, "fire & safety must precede the press section");
		// The forecast is reference material, not the lede.
		assert.ok(pressAt < weatherAt, "press must precede the weather line");
	});

	test("the condensed weather line replaces the two-paragraph forecast", () => {
		const inputs: BriefInputs = {
			...emptyInputs(),
			forecast: [
				forecastItem({
					city: "Chino",
					periodName: "Today",
					isDaytime: true,
					occurred_at: "2026-08-17T13:00:00.000Z",
					external_id: "grid:chino:day",
					body: "Sunny, with a high near 95. West wind 0 to 10 mph.",
					temperature: 95,
					shortForecast: "Sunny",
				}),
				forecastItem({
					city: "Chino",
					periodName: "Tonight",
					isDaytime: false,
					occurred_at: "2026-08-17T13:00:00.000Z",
					external_id: "grid:chino:night",
					body: "Mostly clear, with a low around 69. West wind 0 to 10 mph.",
					temperature: 69,
					shortForecast: "Mostly Clear",
				}),
			],
		};
		const { post } = assembleBrief(inputs, NOW);
		assert.ok(post.bodyMd.includes("Sunny today, high 95 in Chino"));
		// Mid-document it needs a heading; unheaded, it trails the section above.
		assert.ok(post.bodyMd.includes("## Weather"));
		// The verbose NWS sentence must not also be rendered.
		assert.ok(!post.bodyMd.includes("West wind 0 to 10 mph"));
	});
});

describe("weatherGlyph", () => {
	test("maps the NWS vocabulary in priority order", () => {
		assert.equal(weatherGlyph("Sunny"), "clear");
		assert.equal(weatherGlyph("Mostly Clear"), "clear");
		assert.equal(weatherGlyph("Partly Cloudy"), "partly");
		assert.equal(weatherGlyph("Mostly Sunny"), "partly");
		assert.equal(weatherGlyph("Mostly Cloudy"), "cloudy");
		assert.equal(weatherGlyph("Overcast"), "cloudy");
		assert.equal(weatherGlyph("Chance Rain Showers"), "rain");
		assert.equal(weatherGlyph("Patchy Fog"), "fog");
		assert.equal(weatherGlyph("Breezy"), "wind");
		assert.equal(weatherGlyph("Slight Chance Snow Showers"), "snow");
	});

	test("a thunderstorm outranks the rain in its own description", () => {
		// "Chance Showers And Thunderstorms" contains both; the storm is the
		// thing a reader needs to see.
		assert.equal(weatherGlyph("Chance Showers And Thunderstorms"), "storm");
	});

	test("renders no glyph rather than a wrong one", () => {
		// A wrong picture of the weather is worse than none; the words always
		// carry the real forecast.
		assert.equal(weatherGlyph("Areas Of Blowing Dust"), null);
		assert.equal(weatherGlyph(""), null);
		assert.equal(weatherGlyph(null), null);
	});

	test("the glyph is decorative and hidden from assistive tech", () => {
		const line = renderWeatherLine(
			[
				{
					city: "Chino",
					sourceUrl: "https://forecast.weather.gov/Chino",
					periods: [
						{
							name: "Today",
							body: "",
							isDaytime: true,
							temperature: 95,
							shortForecast: "Sunny",
						},
						{
							name: "Tonight",
							body: "",
							isDaytime: false,
							temperature: 69,
							shortForecast: "Mostly Clear",
						},
					],
				},
			],
			(label, url) => `[${label}](${url})`,
		);
		assert.ok(line?.includes('<span class="wx wx--clear" aria-hidden="true">'));
		// The condition still reads in words immediately after the glyph.
		assert.ok(line?.includes("Sunny today, high 95 in Chino"));
	});
});

describe("active weather alerts", () => {
	const HEAT = {
		event: "Heat Advisory",
		ends: "2026-08-20T20:00:00-07:00",
		areaDesc: "San Bernardino and Riverside County Valleys-The Inland Empire",
	};
	const title =
		"Heat Advisory issued August 18 at 11:56AM PDT until August 20 at 8:00PM PDT by NWS San Diego CA";

	function alertRow(id: number, effective: string): ItemRow {
		return item({
			source_key: "nws-alerts",
			item_type: "alert",
			external_id: `urn:oid:${id}`,
			source_url: `https://api.weather.gov/alerts/${id}`,
			title,
			occurred_at: effective,
			meta: JSON.stringify({ ...HEAT, messageType: "Update", effective }),
		});
	}

	// The 2026-08-25 defect, reproduced from the shape the live feed sent.
	function cancelRow(id: number, effective: string, areaDesc: string): ItemRow {
		return item({
			source_key: "nws-alerts",
			item_type: "alert",
			external_id: `urn:oid:${id}`,
			source_url: `https://api.weather.gov/alerts/${id}`,
			title: "The Heat Advisory has been cancelled.",
			occurred_at: effective,
			meta: JSON.stringify({
				event: "Heat Advisory",
				// A cancellation carries the CANCELLED alert's end time, which is
				// why `ends > now` keeps it.
				ends: HEAT.ends,
				areaDesc,
				messageType: "Cancel",
				effective,
			}),
		});
	}

	test("a cancellation is never an active alert, and takes its advisory with it", () => {
		// What the live brief published: "Active alert: The Heat Advisory has
		// been cancelled." beside the warning that replaced it. The advisory had
		// not been lifted, it had been upgraded, and a reader skimming that could
		// conclude the heat was over on a day forecast above 100F.
		const inputs: BriefInputs = {
			...emptyInputs(),
			nwsAlerts: [
				alertRow(1, "2026-08-17T11:56:00-07:00"),
				cancelRow(2, "2026-08-18T03:47:00-07:00", HEAT.areaDesc),
			],
		};
		const { post } = assembleBrief(inputs, NOW);
		assert.doesNotMatch(post.bodyMd, /cancelled/i);
		assert.doesNotMatch(post.bodyMd, /Active alert:.*Heat Advisory/);
	});

	test("a cancellation listing many zones still cancels the one-zone advisory", () => {
		// NWS cancels name every zone the product covered, so an (event, area)
		// key would fail to match the alert being cancelled.
		const inputs: BriefInputs = {
			...emptyInputs(),
			nwsAlerts: [
				alertRow(1, "2026-08-17T11:56:00-07:00"),
				cancelRow(
					2,
					"2026-08-18T03:47:00-07:00",
					`${HEAT.areaDesc}; San Diego County Inland Valleys; Orange County Inland`,
				),
			],
		};
		const { post } = assembleBrief(inputs, NOW);
		assert.doesNotMatch(post.bodyMd, /Heat Advisory/);
	});

	test("a cancellation does not hide a fresh advisory issued after it", () => {
		// Hiding a live heat advisory is the same class of harm as inventing a
		// cancelled one, so only issuances older than the cancel are removed.
		const inputs: BriefInputs = {
			...emptyInputs(),
			nwsAlerts: [
				alertRow(1, "2026-08-17T11:56:00-07:00"),
				cancelRow(2, "2026-08-18T03:47:00-07:00", HEAT.areaDesc),
				alertRow(3, "2026-08-18T09:15:00-07:00"),
			],
		};
		const { post } = assembleBrief(inputs, NOW);
		assert.match(post.bodyMd, /Active alert:.*Heat Advisory/);
		assert.doesNotMatch(post.bodyMd, /cancelled/i);
	});

	test("one advisory re-issued three times renders one alert", () => {
		const inputs: BriefInputs = {
			...emptyInputs(),
			nwsAlerts: [
				alertRow(1, "2026-08-17T11:56:00-07:00"),
				alertRow(2, "2026-08-17T14:47:00-07:00"),
				alertRow(3, "2026-08-17T16:58:00-07:00"),
			],
		};
		const { post } = assembleBrief(inputs, NOW);
		const occurrences = post.bodyMd.split("**Active alert:**").length - 1;
		assert.equal(occurrences, 1);
	});

	test("the advisory text is prose and only the label is a citation badge", () => {
		// A 90-character title inside a nowrap citation badge produced a badge
		// too wide to break, which overflowed the column into the rail.
		const inputs: BriefInputs = {
			...emptyInputs(),
			nwsAlerts: [alertRow(1, "2026-08-17T11:56:00-07:00")],
		};
		const { post } = assembleBrief(inputs, NOW);
		// The link is the archive page for the alert, not the CAP JSON URL: the
		// brief and the alert post cite the same readable record.
		assert.ok(
			post.bodyMd.includes(
				`([NWS](${archiveUrl("0000000000000000000000000000000000000000000000000000000000000001", "urn:oid:1")}))`,
			),
		);
		assert.ok(!post.bodyMd.includes(`[${title}]`));
		// The advisory itself still reads in full.
		assert.ok(post.bodyMd.includes("Heat Advisory issued August 18"));
	});
});

describe("prerequisite tiers", () => {
	test("only the two weather sources can block the brief", () => {
		assert.deepEqual(
			[...BLOCKING_PREREQUISITE_SOURCES],
			["nws-forecast", "nws-alerts"],
		);
	});

	test("the tiers partition the canonical 19 with no overlap", () => {
		assert.equal(
			BLOCKING_PREREQUISITE_SOURCES.length +
				OPTIONAL_PREREQUISITE_SOURCES.length,
			DAILY_BRIEF_PREREQUISITE_SOURCES.length,
		);
		const blocking: readonly string[] = BLOCKING_PREREQUISITE_SOURCES;
		assert.deepEqual(
			OPTIONAL_PREREQUISITE_SOURCES.filter((k) => blocking.includes(k)),
			[],
		);
	});

	// A source with no section would degrade invisibly — the exact failure the
	// tiering exists to prevent.
	test("every optional source names a section and a reader-facing label", () => {
		for (const key of OPTIONAL_PREREQUISITE_SOURCES) {
			assert.ok(PREREQUISITE_SECTIONS[key]?.length, `${key} has no section`);
			assert.ok(PREREQUISITE_LABEL[key], `${key} has no label`);
		}
	});
});

describe("degraded sections", () => {
	function degraded(keys: string[]): BriefInputs {
		return { ...emptyInputs(), degradedSources: keys };
	}

	test("an unreachable calendar source renders Today rather than omitting it", () => {
		const { post } = assembleBrief(degraded(["cbwcd-events"]), NOW);
		assert.match(post.bodyMd, /## Today/);
		assert.match(post.bodyMd, /Not checked this morning/);
		assert.match(post.bodyMd, /Chino Basin Water Conservation District events/);
	});

	test("the reader never sees the internal scrape key", () => {
		const { post } = assembleBrief(degraded(["cbwcd-events"]), NOW);
		assert.doesNotMatch(post.bodyMd, /cbwcd-events/);
	});

	test("a morning with a silent source is not called a quiet morning", () => {
		const { post } = assembleBrief(degraded(["cbwcd-events"]), NOW);
		assert.doesNotMatch(post.bodyMd, /A quiet morning/);
	});

	test("with nothing degraded the quiet-morning line still ships", () => {
		const { post } = assembleBrief(emptyInputs(), NOW);
		assert.match(post.bodyMd, /A quiet morning/);
		assert.doesNotMatch(post.bodyMd, /Not checked this morning/);
	});

	test("a source feeding two sections is noted in both", () => {
		const { post } = assembleBrief(degraded(["chino-news-rss"]), NOW);
		assert.match(post.bodyMd, /## Fire & safety/);
		assert.match(post.bodyMd, /## Today/);
		assert.equal(
			(post.bodyMd.match(/Not checked this morning/g) ?? []).length,
			2,
		);
	});

	test("several dead sources in one section share one note", () => {
		const { post } = assembleBrief(
			degraded(["cbwcd-events", "sbclib-events"]),
			NOW,
		);
		assert.equal(
			(post.bodyMd.match(/Not checked this morning/g) ?? []).length,
			1,
		);
		assert.match(post.bodyMd, /Those sources did not answer/);
	});
});

describe("briefAttributionsFromFile", () => {
	const dir = mkdtempSync(join(tmpdir(), "cvt-attr-"));

	// briefAttributionsFromFile resolves against ROOT, as production file_paths
	// are repo-relative, so hand it a path relative to ROOT rather than the
	// absolute temp one.
	function writeBrief(name: string, post: NewPost): string {
		const abs = join(dir, name);
		writeFileSync(abs, renderPostFile(post, "2026-08-22T13:05:00.000Z"));
		return relative(ROOT, abs);
	}

	test("reads back exactly what renderPostFile wrote", () => {
		const urls = [
			"https://www.championnewspapers.com/community_news/article_abc123.html",
			"https://www.dailybulletin.com/2026/08/20/a-story-about-chino/",
		];
		const file_path = writeBrief("brief-a.md", {
			title: 'A brief with "quotes" in it',
			postType: "daily-brief",
			tier: "A",
			slug: "2026-08-22-daily-brief",
			bodyMd: "## In the local press\n\nbody",
			sources: ["https://api.weather.gov/alerts/x"],
			attributions: urls,
		});

		assert.deepEqual(briefAttributionsFromFile({ file_path }), urls);
	});

	test("a brief that carried no headlines yields nothing", () => {
		const file_path = writeBrief("brief-b.md", {
			title: "A quiet brief",
			postType: "daily-brief",
			tier: "A",
			slug: "2026-08-21-daily-brief",
			bodyMd: "body",
			sources: ["https://api.weather.gov/alerts/x"],
		});

		assert.deepEqual(briefAttributionsFromFile({ file_path }), []);
	});

	test("an attributions line in the body is not mistaken for the list", () => {
		// The reader must stop at the frontmatter delimiter, or a brief quoting
		// the word in its prose would poison the already-carried set.
		const file_path = writeBrief("brief-c.md", {
			title: "A brief mentioning the word",
			postType: "daily-brief",
			tier: "A",
			slug: "2026-08-20-daily-brief",
			bodyMd: 'attributions:\n  - "https://evil.example/not-a-headline"',
			sources: ["https://api.weather.gov/alerts/x"],
		});

		assert.deepEqual(briefAttributionsFromFile({ file_path }), []);
	});

	test("a brief with no closing delimiter yields nothing", () => {
		// Truncated mid-write, or hand-edited. Splitting on "---" would hand the
		// whole remainder back as "frontmatter", and a URL quoted anywhere in the
		// body would silently join the already-carried set — suppressing a real
		// headline as though a reader had already seen it.
		const name = "brief-truncated.md";
		const abs = join(dir, name);
		writeFileSync(
			abs,
			[
				"---",
				'title: "A truncated brief"',
				"post_type: daily-brief",
				"",
				"attributions:",
				'  - "https://www.championnewspapers.com/community_news/article_ff0000.html"',
			].join("\n"),
		);

		assert.deepEqual(
			briefAttributionsFromFile({ file_path: relative(ROOT, abs) }),
			[],
		);
	});

	test("a file that is not a post at all yields nothing", () => {
		const abs = join(dir, "not-a-post.md");
		writeFileSync(
			abs,
			'# Just a heading\n\nattributions:\n  - "https://x.example/y"\n',
		);
		assert.deepEqual(
			briefAttributionsFromFile({ file_path: relative(ROOT, abs) }),
			[],
		);
	});

	test("a missing file is empty, not an exception", () => {
		assert.deepEqual(
			briefAttributionsFromFile({
				file_path: relative(ROOT, join(dir, "nope.md")),
			}),
			[],
		);
	});
});

describe("dropAlertPostsShownAsActive", () => {
	// The live bug (2026-08-23): "Active alert" and "New on the record" both
	// carried the same two heat advisories, stamped with different issuance
	// times, because the brief keeps the newest issuance and the post keeps the
	// earliest so its slug stays stable across re-issues.
	const HEAT_META = {
		event: "Heat Advisory",
		areaDesc: "San Bernardino County Valleys",
		ends: "2026-08-25T10:00:00-07:00",
	};

	function issuance(id: number, over: Record<string, unknown> = {}): ItemRow {
		return item({
			source_key: "nws-alerts",
			item_type: "alert",
			external_id: `urn:oid:${id}`,
			source_url: `https://api.weather.gov/alerts/${id}`,
			title: `Heat Advisory issued August ${id}`,
			meta: JSON.stringify({ ...HEAT_META, ...over }),
		});
	}

	/** The slug the alert generator builds for a given issuance. */
	function alertPost(row: ItemRow, over: Partial<PostRow> = {}): PostRow {
		return post({
			post_type: "alert",
			slug: alertPostSlug("2026-08-22", "Heat Advisory", row),
			...over,
		});
	}

	test("drops the post for an advisory already shown as an active alert", () => {
		const earliest = issuance(22);
		const newest = issuance(23);
		const out = dropAlertPostsShownAsActive(
			[alertPost(earliest)],
			[newest],
			[earliest, newest],
		);
		assert.deepEqual(
			out,
			[],
			"the post is the same advisory as the line above",
		);
	});

	test("keeps an alert post whose advisory is no longer active", () => {
		const expired = issuance(20, { event: "Flood Watch" });
		const active = issuance(23);
		const out = dropAlertPostsShownAsActive(
			[alertPost(expired)],
			[active],
			[expired, active],
		);
		assert.equal(out.length, 1, "an expired advisory appears nowhere else");
	});

	test("never touches non-alert posts", () => {
		const active = issuance(23);
		const preview = post({ slug: "2026-08-24-chino-preview" });
		const out = dropAlertPostsShownAsActive([preview], [active], [active]);
		assert.deepEqual(out, [preview]);
	});

	test("leaves nixle posts alone even though they are alert-typed", () => {
		// Nixle slugs end `-nixle-<hash>` and are never rendered above, so the
		// suffix match has to be specific enough to miss them.
		const active = issuance(23);
		const nixle = post({
			post_type: "alert",
			slug: `2026-08-17-vehicle-theft-nixle-${alertPostSlugHash(active)}`,
		});
		const out = dropAlertPostsShownAsActive([nixle], [active], [active]);
		assert.deepEqual(out, [nixle]);
	});

	test("is a no-op when nothing is active", () => {
		const row = issuance(22);
		const posts = [alertPost(row)];
		assert.deepEqual(dropAlertPostsShownAsActive(posts, [], [row]), posts);
	});

	test("treats an expired same-area advisory as a re-issue and drops it", () => {
		// Yesterday's Heat Advisory expired and today's is active. `ends` moves
		// across issuances, so this is indistinguishable from one advisory that
		// got extended -- the same tradeoff dropSupersededAlerts makes. Pinned
		// so the suppression is a decision rather than a surprise.
		const yesterday = issuance(22, { ends: "2026-08-22T20:00:00-07:00" });
		const today = issuance(23);
		const out = dropAlertPostsShownAsActive(
			[alertPost(yesterday)],
			[today],
			[yesterday, today],
		);
		assert.deepEqual(out, []);
	});

	test("a different product is not the same advisory", () => {
		// An Extreme Heat Watch overlapping a Heat Advisory is a second warning.
		const advisory = issuance(23);
		const watch = issuance(24, { event: "Extreme Heat Watch" });
		const out = dropAlertPostsShownAsActive(
			[alertPost(watch)],
			[advisory],
			[advisory, watch],
		);
		assert.equal(out.length, 1, "the watch is not the advisory");
	});
});
