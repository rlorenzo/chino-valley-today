// What the weekly podcast is allowed to talk about: last week's published
// posts, and the week ahead.
//
// Both halves are read back out of what the site already published rather than
// re-derived from the item tables. The episode is a review OF the record, so
// anything it mentions has already been through the gates once, and the URL it
// cites is a page a listener can actually open.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePostFile } from "../admin/render.ts";
import type { Db } from "../db/index.ts";
import {
	CALENDAR_SOURCES,
	heldForReview,
	laTimeOf,
	railEntries,
	selectUpcomingEvents,
} from "../pipeline/daily-brief.ts";
import {
	type BriefEventAhead,
	listPosts,
	type NewPost,
	type PostRow,
} from "../pipeline/posts.ts";
import { SITE_ORIGIN } from "../pipeline/site-url.ts";
import { ROOT } from "../store.ts";
import { queryItems } from "../tiera/queries.ts";
import {
	alertPostSlugHashOf,
	dedupeByKey,
	localMeetingDate,
} from "../tiera/util.ts";

export interface PodcastPost {
	slug: string;
	title: string;
	url: string;
	publishedAt: string;
	bodyMd: string;
	// Carried so a check can tell a PREVIEW from a recap. A preview says a
	// meeting is scheduled and nothing more; a turn citing one must not speak
	// of it in the past tense (podcastChecks). W39 said the Board of Education
	// "held a regular meeting" on the strength of a preview alone.
	postType: string;
}

/** A calendar listing, or an unbroken run of all-day ones. */
export interface PodcastEvent extends BriefEventAhead {
	/** Last day of the run (YYYY-MM-DD); absent on a single-day event. */
	through?: string;
}

export interface PodcastInputs {
	posts: PodcastPost[];
	events: PodcastEvent[];
}

// A post digesting the record rather than entering it is not a story to review:
// the brief is a daily assembly of the same posts, the weekly news_digest is a
// roundup of them, and last week's podcast is this one talking about itself.
// Feeding one back in makes the episode recap a recap — and because digest
// entries are truncated teasers, the generator completes the ellipsis and
// invents detail (see truncateTeaser in ../tiera/util.ts).
//
// Typed against the NewPost union so a separator typo ("news-digest") is a
// build error rather than a filter that silently stops filtering.
// src/pipeline/topics.ts has a near-twin, UNTOPICED_POST_TYPES, that answers a
// different question; the two are intentionally not shared.
const EXCLUDED_TYPES: ReadonlySet<string> = new Set<NewPost["postType"]>([
	"daily-brief",
	"news_digest",
	"podcast",
]);

/**
 * An instant that lands on `laDate` in BOTH the Pacific and the UTC calendar.
 *
 * Callers read one projection or the other and must agree: isoWeekOf() works
 * on UTC fields, while selectUpcomingEvents() projects to the Pacific day.
 * 19:00Z is late morning Pacific whether the offset is -7 or -8, so this needs
 * no DST branch — which midnight Pacific, the natural spelling, would.
 */
export function pacificDay(laDate: string): Date {
	return new Date(`${laDate}T19:00:00Z`);
}

/** YYYY-MM-DD plus N calendar days, on UTC fields, so DST cannot shift it. */
export function laDatePlusDays(laDate: string, days: number): string {
	const [y, m, d] = laDate.split("-").map(Number);
	return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * The oldest episode held for audio — its render failed, or a human approved
 * it in the dashboard — or undefined if there is no backlog.
 *
 * An episode held this way is a work item, not a property of today's date. The
 * podcast timer fires Mondays only, so keying the resume off the current week's
 * slug strands anything approved Tuesday through Sunday: the next firing
 * computes the NEXT week's slug and generates a fresh episode over the top of
 * it. Callers derive the week from this row's `meeting_date` instead.
 */
export function pendingAudioEpisode(db: Db): PostRow | undefined {
	// listPosts is created_at DESC, so findLast is the oldest.
	return listPosts(db, "held").findLast(
		(p) => p.post_type === "podcast" && p.held_reason?.startsWith("audio:"),
	);
}

// Last week's weather already happened. A heat advisory that expired on
// Thursday is not news on Monday, and the W38 draft spent three of its turns
// on expired advisories — the single least interesting thing in the episode.
//
// Expiry cannot be the test, even though every alert carries one: generateAlerts
// mints a post only for an advisory still in force (src/tiera/alerts.ts), so by
// Monday nearly every alert post in the window has lapsed, the consequential
// ones included. The test is what KIND of weather it was — whether anything is
// left to say once the forecast runs out. Flooding leaves damage behind; a
// tsunami is an event that happened. Heat, wind, fog, frost, air quality and
// fire WEATHER are all forecasts of risk, and a risk that did not materialise
// is not a story. One that did arrives as a sheriff's release instead.
//
// Written as a keep-list rather than a drop-list so an NWS product nobody
// anticipated is dropped rather than kept: a miss costs one dull turn, which is
// the thing being fixed, not a wrong one.
const CONSEQUENTIAL_WEATHER_RE = /\b(flood|tsunami)/i;

// A standing program — Preschool Storytime, Craft Corner, Movers and Shakers —
// is not something that happened to be scheduled this week, and naming one as
// news wastes the slot. Two signals together identify it:
//
//   1. A RUN of at least RECURRING_WEEK_THRESHOLD weeks that contains the
//      episode's own week. Measured over the whole calendar the split is
//      unambiguous: recurring library programs run 6 to 8 weeks and 112 titles
//      appear in exactly one week. The run must CONTAIN the anchor, not merely
//      land on one side of it — the calendar query is unbounded in both
//      directions, so a summer series that ended in August would otherwise keep
//      suppressing an isolated September revival, and a November series would
//      suppress it from the future. It is walked outward in both directions,
//      because a series starting in the episode's own week is standing too.
//   2. Two ADJACENT weeks within the stretch the walk covers, which is as far
//      out as it needs to go to reach the threshold and no further. Adjacency
//      further out than that does not count, deliberately: a weekly programme
//      missing at most MAX_GAP_WEEKS always has its adjacent pair inside that
//      stretch, so anything only adjacent beyond it is running at some other
//      cadence and is the episode's to name.
//
// Signal 2 is load-bearing and separates a weekly programme from a periodic
// meeting: "City Council - Regular Meeting" on the first and third Tuesday
// reaches three weeks of any run that tolerates a gap, and it is exactly the
// event the episode exists to name. A fortnightly meeting never runs two weeks
// in a row; a weekly programme does, constantly.
//
// The run tolerates MAX_GAP_WEEKS missing weeks, which an unbroken run did not.
// A missing week is routine — a holiday closure, a cancelled session, a scrape
// that came back empty — and one of them used to reset the count to nothing.
// Toddler Boot Camp ran five of the six weeks to 2026-09-21 and still leaked
// into the W39 episode as news, because nothing was scraped for the week of
// September 7 and the run broke at two.
const RECURRING_WEEK_THRESHOLD = 3;
/** Consecutive missing weeks a run survives. One holiday, one empty scrape. */
const MAX_GAP_WEEKS = 1;

function normalizeTitle(title: string): string {
	return title.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Which Monday–Sunday week a Pacific calendar day falls in, as an integer, so
 * "the week after" is `+ 1` rather than string math over ISO week-years.
 * The boundary is not arbitrary: it has to be the episode's own Monday–Sunday
 * week, or a series whose first occurrence is Thursday through Sunday lands in
 * the NEXT bucket and misses the anchor. The `+ 3` shifts epoch day 0, a
 * Thursday, back onto a Monday.
 */
function weekIndexOf(occurredAt: string | null): number | null {
	if (!occurredAt) return null;
	const day = localMeetingDate(occurredAt);
	if (!day) return null;
	const [y, m, d] = day.split("-").map(Number);
	return Math.floor((Date.UTC(y, m - 1, d) / 86_400_000 + 3) / 7);
}

/**
 * Titles that recur week after week as of `anchorDate` (YYYY-MM-DD, the
 * episode's Monday). The week-ahead segment is for what makes this week
 * different from the last one; a program that runs every Tuesday is not that,
 * and 41 events of which 28 are storytimes bury the one that is.
 *
 * A weekly program always has an occurrence in the anchor's own Monday–Sunday
 * week, whatever weekday it runs on, so requiring the run to span it costs
 * nothing for a live series, expires a finished one, and ignores a disconnected
 * series months out. A run that starts in the anchor week and continues forward
 * still qualifies.
 */
export function standingProgramTitles(
	items: { title: string | null; occurred_at: string | null }[],
	anchorDate: string,
): Set<string> {
	const anchorWeek = weekIndexOf(anchorDate);
	if (anchorWeek === null) throw new Error(`unusable anchor: ${anchorDate}`);
	const weeks = new Map<string, Set<number>>();
	for (const item of items) {
		const title = item.title ? normalizeTitle(item.title) : "";
		const week = weekIndexOf(item.occurred_at);
		if (!title || week === null) continue;
		let seen = weeks.get(title);
		if (!seen) {
			seen = new Set();
			weeks.set(title, seen);
		}
		seen.add(week);
	}
	const standing = new Set<string>();
	for (const [title, seen] of weeks) {
		if (!seen.has(anchorWeek)) continue;
		// Walk out from the anchor in one direction, over gaps of up to
		// MAX_GAP_WEEKS, and report how many weeks the run picked up and whether
		// any two of them were adjacent. Stops once the threshold is reachable —
		// a programme running since the first scrape is not walked back over the
		// whole stored history, and that bound is what scopes signal 2 above.
		const walk = (step: number) => {
			let found = 0;
			let adjacent = false;
			// Consecutive weeks missed since the last hit. Zero means the previous
			// week was seen, which is what makes this hit an adjacent pair — the
			// anchor itself counts as the first "previous week seen".
			let gap = 0;
			for (
				let w = anchorWeek + step;
				found + 1 < RECURRING_WEEK_THRESHOLD;
				w += step
			) {
				if (seen.has(w)) {
					found++;
					if (gap === 0) adjacent = true;
					gap = 0;
				} else if (++gap > MAX_GAP_WEEKS) break;
			}
			return { found, adjacent };
		};
		const back = walk(-1);
		const fwd = walk(1);
		const run = 1 + back.found + fwd.found;
		if (run >= RECURRING_WEEK_THRESHOLD && (back.adjacent || fwd.adjacent)) {
			standing.add(title);
		}
	}
	return standing;
}

/**
 * One listing per title per day and start time. Two calendars carrying the
 * same meeting is routine — W38 had "City Council - Regular Meeting" twice —
 * and a script that reads both sounds broken. Same-title sessions at different
 * times (a 10 AM and a 2 PM craft session) are distinct and both kept; a
 * listing with no clock time is dropped when a timed listing of that title
 * exists that day, and a run when one exists on every day it covers. Of two
 * untimed listings the longer run is kept, or its later days would be lost.
 * Otherwise which listing of a session survives is arbitrary, so dedupeByKey's
 * last-wins is fine.
 */
export function dedupeEvents<
	T extends {
		title: string;
		date: string;
		time?: string | null;
		through?: string;
	},
>(events: T[]): T[] {
	const day = (e: T, date = e.date) => `${date}|${normalizeTitle(e.title)}`;
	const minutes = (e: T) => minutesOfDay(e.time ?? null);
	const timedDays = new Set(
		events.filter((e) => minutes(e) !== null).map((e) => day(e)),
	);
	const timedThroughout = (e: T) => {
		const end = e.through ?? e.date;
		let date = e.date;
		while (date <= end && timedDays.has(day(e, date)))
			date = laDatePlusDays(date, 1);
		return date > end;
	};
	const runEnds = new Map<string, string>();
	for (const e of events) {
		if (e.through && e.through > (runEnds.get(day(e)) ?? ""))
			runEnds.set(day(e), e.through);
	}
	return dedupeByKey(
		events.filter(
			(e) =>
				minutes(e) !== null ||
				(e.through === runEnds.get(day(e)) && !timedThroughout(e)),
		),
		(e) => `${day(e)}|${minutes(e) ?? ""}`,
	);
}

/**
 * One entry per unbroken daily run of an all-day listing. A school calendar
 * files a week-long food drive as seven rows, which crowds the list the script
 * picks from. Timed listings are left alone: each night of a play has its own
 * start time, and the listing for that night is what a turn cites.
 *
 * `listings` is the calendar `events` was drawn from, before any row was folded.
 * The end date comes from there: a holiday closure absorbs days out of the
 * middle of a break, which would otherwise cut the run short.
 */
export function mergeAllDayRuns(
	events: PodcastEvent[],
	listings: Pick<PodcastEvent, "title" | "date" | "venue">[] = events,
): PodcastEvent[] {
	const key = (e: Pick<PodcastEvent, "title" | "venue">, date: string) =>
		`${normalizeTitle(e.title)}|${e.venue ?? ""}|${date}`;
	const listed = new Set(listings.map((e) => key(e, e.date)));
	const covered = new Set<string>();
	return events.flatMap((e) => {
		if (e.time !== "all day") return [e];
		if (covered.has(key(e, e.date))) return [];
		let last = e.date;
		for (
			let day = e.date;
			listed.has(key(e, day));
			day = laDatePlusDays(day, 1)
		) {
			covered.add(key(e, day));
			last = day;
		}
		return [last === e.date ? e : { ...e, through: last }];
	});
}

/**
 * A past-week weather advisory with nothing left to say by Monday.
 *
 * Gated on the slug marker and not on `post_type` alone, because
 * nixle-releases.ts mints alert-typed posts too and a sheriff's release about
 * a wind-downed line or a rain closure is real news. Same join the brief uses
 * in dropAlertPostsShownAsActive.
 */
function isRoutineWeatherAlert(
	post: Pick<PostRow, "post_type" | "slug">,
	title: string,
): boolean {
	if (post.post_type !== "alert") return false;
	if (alertPostSlugHashOf(post.slug) === null) return false;
	return !CONSEQUENTIAL_WEATHER_RE.test(title);
}

/**
 * Minutes past midnight for a rail entry's time ("6:00 PM", "11:30 AM"), or
 * null for "all day", a null, or any spelling this does not recognise. Null
 * means "do not judge it on the clock" everywhere it is used.
 */
function minutesOfDay(time: string | null): number | null {
	const m = time?.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
	if (!m) return null;
	return (
		((Number(m[1]) % 12) + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + Number(m[2])
	);
}

/**
 * Events a listener can still act on, given when the episode is being made.
 *
 * The week-ahead horizon opens on the Sunday before the episode, so the Monday
 * it publishes is inside it — and an 11:30 AM Monday listing read out by an
 * episode assembled at 12:30 PM is over before anyone hears it. W39 carried
 * exactly that. A same-day event with no parseable clock time ("all day", or a
 * listing with no time at all) stays: it may well still be running.
 *
 * Only today's listings are judged. Earlier days are cut before runs are
 * merged, because a run's date is the day it started.
 */
function stillAhead(events: PodcastEvent[], now: Date): PodcastEvent[] {
	const today = localMeetingDate(now.toISOString());
	// Same clock and the same "6:00 PM" spelling the listings themselves carry,
	// so one parser reads both. laTimeOf returns null at exactly midnight, which
	// is minute zero — every listing is still ahead of it.
	const nowMinutes = minutesOfDay(laTimeOf(now.toISOString())) ?? 0;
	return events.filter((e) => {
		if (e.date !== today) return true;
		const start = minutesOfDay(e.time);
		return start === null || start >= nowMinutes;
	});
}

/**
 * `monday` is any instant on the episode's Monday, Pacific.
 *
 * The window is compared as Pacific CALENDAR DAYS, not as instants seven days
 * apart: an instant window drifts by an hour across a DST boundary and would
 * move a Sunday-evening post in or out of the episode twice a year.
 */
export function podcastInputs(
	db: Db,
	monday: Date,
	now: Date = new Date(),
): PodcastInputs {
	const mondayDate = localMeetingDate(monday.toISOString());
	if (!mondayDate) throw new Error(`unusable episode date: ${monday}`);
	const weekStart = laDatePlusDays(mondayDate, -7);

	const posts: PodcastPost[] = [];
	for (const row of listPosts(db, "published")) {
		if (EXCLUDED_TYPES.has(row.post_type)) continue;
		if (!row.published_at) continue;
		// "Last week" means what happened, not what was written about. A
		// preview published last Friday for an event two weeks out is neither
		// last week's news nor next week's schedule, and the W38 draft recapped
		// a September 26 celebration as though it had already happened. If the
		// event is close enough to matter the week-ahead segment picks it up
		// from the calendar; further out, it waits for the episode that covers
		// the week it lands in.
		if (row.meeting_date && row.meeting_date >= mondayDate) continue;
		const day = localMeetingDate(row.published_at);
		if (day === null || day < weekStart || day >= mondayDate) continue;
		const parsed = parsePostFile(
			readFileSync(join(ROOT, row.file_path), "utf8"),
		);
		const title = parsed.title || row.slug;
		// After the file read, because the title lives in the frontmatter and
		// PostRow does not carry it.
		if (isRoutineWeatherAlert(row, title)) continue;
		posts.push({
			slug: row.slug,
			title,
			// Astro's glob loader lowercases the filename into the collection id and
			// routes /posts/<id>/ (see postUrl in site/src/lib/record.ts). createPost
			// normalizes the stored slug to match, so the stored slug IS the id.
			url: `${SITE_ORIGIN}/posts/${row.slug}/`,
			publishedAt: row.published_at,
			bodyMd: parsed.body,
			postType: row.post_type,
		});
	}
	posts.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));

	// The brief's own week-ahead rail, asked for a different week. Anchored on
	// the SUNDAY before the episode because selectUpcomingEvents is exclusive of
	// its anchor day. The horizon runs past the episode's own week so a run of
	// all-day listings reports its real last day rather than the window's edge;
	// anything STARTING after that Sunday is cut once the runs are merged.
	// Unapproved rows must not count toward a standing program either.
	const calendar = queryItems(db, {
		sourceKeys: CALENDAR_SOURCES,
		itemTypes: ["event"],
	}).filter((row) => !heldForReview(row));
	const standing = standingProgramTitles(calendar, mondayDate);
	const weekEnd = laDatePlusDays(mondayDate, 6);
	const upcoming = selectUpcomingEvents(
		calendar,
		pacificDay(laDatePlusDays(mondayDate, -1)),
	);
	const today = localMeetingDate(now.toISOString()) ?? "";
	// Runs are merged before the dedupe, which ignores the venue: the other way
	// round, another school's same-title listing would take a day out of a run.
	// The clock comes last, so a listing that has already started still replaces
	// its all-day duplicate.
	const events = stillAhead(
		dedupeEvents(
			mergeAllDayRuns(
				railEntries(upcoming, (url) => url).filter(
					(e) => e.date >= today && !standing.has(normalizeTitle(e.title)),
				),
				upcoming.filter((e) => e.timeLabel === "all day"),
			),
		),
		now,
	).filter((e) => e.date <= weekEnd);

	return { posts, events };
}
