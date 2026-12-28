// Chino Youth Museum events, ingested from the museum's Mailchimp newsletter.
//
// Why email: chinoyouthmuseum.com does not allow automated access, and the
// newsletter is the museum's own delivery channel for its calendar. It arrives
// in the same subscribed mailbox the Nixle ingester reads (same IMAP
// credentials), from CYM@cityofchino.org.
//
// Why a vision model: every event in the newsletter is a designed flyer image
// with no alt text; the text/plain part carries only links. Each flyer is read
// by the `vision` LLM task (one image per request: the DO model takes at most
// 4). EDITORIAL.md keeps calendar items zero-LLM, so every extracted event is
// stored with meta.review = "pending" and stays off Today and the calendar until a
// human approves it with `npm run cym:review`.
//
// Each flyer is read once: an image URL that already has a document row is
// skipped, which also makes the museum's resends (same flyers, new campaign
// a few days later) free. A flyer is archived only after its read succeeds, so
// a failed call is retried on the next run.
//
// Fetching the flyers: mcusercontent.com's robots.txt disallows all crawlers.
// These are not crawled pages but the images embedded in an email delivered to
// us, fetched exactly as a mail client renders them, so robots is skipped for
// those URLs only. Tracking links (list-manage.com) are never fetched. This is
// the exception EDITORIAL.md records under "Images embedded in subscribed email".
//
// source_url: the campaign's public archive page (usN.campaign-archive.com),
// built from the unsubscribe link's u= and c= parameters. That host also
// disallows crawlers; we only link it for readers and never fetch it.

import * as cheerio from "cheerio";
import { simpleParser } from "mailparser";
import type { Db } from "../db/index.ts";
import { chat, parseJsonResponse } from "../llm/client.ts";
import { LLM_TASKS } from "../llm/config.ts";
import { parseMeta, queryItems } from "../tiera/queries.ts";
import { laWallToIso } from "./civicplus-rss.ts";
import { idSlug } from "./external-id.ts";
import { mailboxCredentials, withAllMail } from "./mailbox.ts";
import type { NewItemInput, ScraperContext, ScraperDef } from "./types.ts";

const SENDER = "CYM@cityofchino.org";
const VENUE = "Chino Youth Museum";
const RUN_BUDGET_MS = 10 * 60_000;
const FLYER_BUDGET_MS = 3 * 60_000;
// The museum's Mailchimp account (the u= id in every issue). Mail claiming the
// museum's From address fails DMARC even when genuine (Mailchimp signs with its
// own domains), so the From check alone is spoofable: flyers and the archive
// link are accepted only from this account, so a forged message can at most
// point us at the museum's own images.
const MAILCHIMP_USER = "f8dbe2ab7ac053d83e0acad42";
const FLYER_RE = new RegExp(
	`^https://mcusercontent\\.com/${MAILCHIMP_USER}/images/[\\w-]+\\.(?:png|jpe?g|gif|webp)$`,
	"i",
);

/** Flyer image URLs (in order, deduped) and the public archive URL. */
export function newsletterParts(html: string): {
	flyers: string[];
	archiveUrl: string | null;
} {
	const $ = cheerio.load(html);
	const flyers = [
		...new Set(
			$("img")
				.map((_, el) => $(el).attr("src")?.trim() ?? "")
				.get()
				.filter((src) => FLYER_RE.test(src)),
		),
	];
	let archiveUrl: string | null = null;
	const unsub = $('a[href*="list-manage.com/unsubscribe"]').attr("href");
	// Optional link: a malformed or protocol-relative href must not cost the
	// message its flyers, so parse it leniently and fall back to null.
	const u = unsub ? URL.parse(unsub, "https://list-manage.com/") : null;
	const dc = u?.hostname.match(/\.(us\d+)\.list-manage\.com$/)?.[1];
	const user = u?.searchParams.get("u");
	const campaign = u?.searchParams.get("c");
	if (dc && user === MAILCHIMP_USER && campaign)
		archiveUrl = `https://${dc}.campaign-archive.com/?${new URLSearchParams({ u: user, id: campaign })}`;
	return { flyers, archiveUrl };
}

export interface FlyerEvent {
	title: string;
	date: string; // YYYY-MM-DD
	start: string | null; // HH:MM, 24h
	end: string | null;
	price: string | null;
	details: string | null;
	location: string | null; // printed venue when not the museum itself
}

export function flyerPrompt(sentDate: string): string {
	return (
		`The image is a flyer from a Chino Youth Museum email newsletter sent ${sentDate}. ` +
		"List every public event with a specific date that the flyer states. Rules: copy titles, " +
		"times and prices exactly as printed; when the flyer is a schedule table, title each entry " +
		'"<program heading>: <that row\'s item>"; activities that are part of one event go in that ' +
		"event's details, not as separate events; never guess a date or time that is not printed; " +
		"set location to the place printed for an event held somewhere other than the museum, else null; " +
		"infer only the YEAR, from the send date, and set yearPrinted to whether the flyer itself prints the year; give a recurring series one entry per printed date; " +
		"skip anything without a printed calendar date (weekly crafts by week number, memberships, " +
		"party rentals, field trips, fundraisers, ads). Return JSON: " +
		'{"events":[{"title":string,"date":"YYYY-MM-DD","yearPrinted":boolean,"start":"HH:MM" 24h or null,' +
		'"end":"HH:MM" or null,"price":string or null,"details":string or null,' +
		'"location":string or null}]}'
	);
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const str = (v: unknown): string | null =>
	typeof v === "string" && v.trim() ? v.trim() : null;
// A supplied time must be null, blank, or HH:MM; a number (900) is a bad read.
const badTime = (v: unknown): boolean => {
	if (v == null) return false;
	if (typeof v !== "string") return true;
	const t = v.trim();
	return t !== "" && !HHMM.test(t);
};

/**
 * Validates the model's events. Flyers rarely print a year and the model may
 * pick the one just past ("March 6" in a December issue), so an inferred year
 * is moved on by one when only that puts the date in the accepted window. Anything malformed, or
 * dated implausibly far from the send date, is dropped and reported rather
 * than stored.
 */
export function validateFlyerEvents(
	raw: unknown,
	sentDate: string,
): {
	events: FlyerEvent[];
	rejected: string[];
	malformed: number;
	recentPast: number;
} {
	const list = (raw as { events?: unknown })?.events;
	const events: FlyerEvent[] = [];
	const rejected: string[] = [];
	if (!Array.isArray(list))
		return {
			events,
			rejected: ["no events array"],
			malformed: 1,
			recentPast: 0,
		};
	const sent = Date.parse(`${sentDate}T00:00:00Z`);
	const daysOut = (d: string | null) =>
		d && /^\d{4}-\d{2}-\d{2}$/.test(d)
			? (Date.parse(d) - sent) / 86_400_000
			: NaN;
	const inWindow = (days: number) => days >= -7 && days <= 180;
	let malformed = 0;
	// Well-formed but up to 90 days before the send date: a recap of a past
	// session, not a misread year (which lands a year off).
	let recentPast = 0;
	for (const e of list as Record<string, unknown>[]) {
		const title = str(e?.title);
		const read = str(e?.date);
		const yearLater =
			read?.replace(/^\d{4}/, (y) => String(Number(y) + 1)) ?? null;
		const date =
			e?.yearPrinted === false && inWindow(daysOut(yearLater))
				? yearLater
				: read;
		const start = str(e?.start);
		const end = str(e?.end);
		const days = daysOut(date);
		const bad =
			!title ||
			Number.isNaN(days) ||
			// Date.UTC rolls 2027-02-29 to March 1; reject what doesn't round-trip.
			new Date(sent + days * 86_400_000).toISOString().slice(0, 10) !== date ||
			badTime(e?.start) ||
			badTime(e?.end);
		// Out of range (a past session, a misread year) is a deliberate drop;
		// malformed is a bad read that the caller retries.
		if (bad || !inWindow(days)) {
			if (bad) malformed++;
			else if (days < -7 && days >= -90) recentPast++;
			rejected.push(JSON.stringify(e));
			continue;
		}
		events.push({
			title,
			date: date as string,
			// Zero-padded so "9:00" and "09:00" share one external_id.
			start: start?.padStart(5, "0") ?? null,
			end: end?.padStart(5, "0") ?? null,
			price: str(e?.price),
			details: str(e?.details),
			location: str(e?.location),
		});
	}
	return { events, rejected, malformed, recentPast };
}

function to12h(hhmm: string): string {
	const [h, m] = hhmm.split(":").map(Number);
	return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

export function flyerEventToItem(
	e: FlyerEvent,
	opts: {
		sourceUrl: string;
		flyerUrl: string;
		subject: string;
		sent?: string;
		model: string;
	},
): Omit<NewItemInput, "document_id"> {
	// validateFlyerEvents has already checked date and start; LA wall clock -> UTC.
	const [y, mo, d] = e.date.split("-").map(Number);
	const [h, mi] = (e.start ?? "00:00").split(":").map(Number);
	const body = [e.details, e.price && `Price: ${e.price}`]
		.filter(Boolean)
		.join("\n");
	const place = e.location ? `--${idSlug(e.location)}` : "";
	return {
		source_url: opts.sourceUrl,
		item_type: "event",
		// The start time is part of the identity: a 10 AM and a 2 PM session of
		// one program on one flyer are two events (DB upsert and calendar
		// dedupe both key on this). The title slug is not truncated: long titles
		// sharing a prefix are still distinct events. A printed venue is part of
		// it too, so the same session at the museum and at a library stay two.
		// "--" never occurs inside an idSlug, so a title ending "at <place>"
		// cannot collide with a title plus a printed venue.
		external_id: `${e.date}-${e.start?.replace(":", "") ?? "notime"}-${idSlug(e.title)}${place}`,
		title: e.title,
		body: body || null,
		occurred_at: laWallToIso(Date.UTC(y, mo - 1, d, h, mi)),
		meta: {
			// The museum's own newsletter: its events are at the museum unless
			// the flyer prints another place. Shown in the approval queue.
			venue: e.location ?? VENUE,
			// No allDay: a flyer without a start time did not say the event runs
			// all day. The brief shows no time for a midnight carrier.
			eventTimes: e.start
				? `${to12h(e.start)}${e.end ? ` - ${to12h(e.end)}` : ""}`
				: e.end
					? `until ${to12h(e.end)}`
					: null,
			price: e.price,
			flyerUrl: opts.flyerUrl,
			newsletter: opts.subject,
			// Send time: shown in cym:review, and picks the newest newsletter's
			// reading of an event (reconcile).
			sent: opts.sent ?? null,
			// One event across newsletters: day, title and printed venue, but not
			// the time, so a later flyer that moves the time still replaces it.
			eventKey: `${e.date}-${idSlug(e.title)}${place}`,
			extractedBy: opts.model,
			// Read off an image by an LLM: held from Today and the calendar
			// until approved (npm run cym:review). reconcile sets the real value.
			review: "pending",
			tier: "C",
		},
	};
}

/**
 * Recomputes meta.review for every museum event from the stored readings and
 * decisions, so the result never depends on the order flyers were read or
 * decided. Every reading stays; only the newest newsletter's readings of an
 * event (meta.eventKey) are live, and a flyer reprinted in a later issue
 * counts as part of it (relist). One reading per session (external_id) is
 * live: if the issue's flyers disagree, the one whose content was decided
 * most recently, else the lowest fingerprint. It takes the latest decision
 * made on any reading with the same content (meta.fp), else "pending". Every
 * other reading is "superseded".
 * Runs after each stored flyer and each approve or reject.
 * ponytail: rescans every museum event each time; fine at a few newsletters a
 * month, scope it to the changed eventKeys if that ever grows large.
 */
export function reconcile(db: Db): void {
	const rows = queryItems(db, {
		sourceKeys: ["cym-newsletter-mail"],
		itemTypes: ["event"],
	}).map((r) => {
		const m = parseMeta(r.meta);
		return {
			...r,
			m,
			sent: String(m.sent ?? ""),
			// Everything a reviewer checks: a decision applies to every reading
			// with the same content, so an unchanged reprint keeps it.
			fp: JSON.stringify([
				r.external_id,
				r.title,
				m.eventTimes,
				m.price,
				m.venue,
			]),
		};
	});
	const newest = new Map<unknown, string>();
	const decided = new Map<string, Record<string, unknown>>();
	for (const r of rows) {
		if (r.sent > (newest.get(r.m.eventKey) ?? ""))
			newest.set(r.m.eventKey, r.sent);
		const d = decided.get(r.fp);
		if (r.m.decision && (!d || String(r.m.decidedAt) >= String(d.decidedAt)))
			decided.set(r.fp, r.m);
	}
	const rank = (r: (typeof rows)[number]) =>
		String(decided.get(r.fp)?.decidedAt ?? "");
	const winner = new Map<unknown, (typeof rows)[number]>();
	for (const r of rows
		.filter((r) => r.sent === (newest.get(r.m.eventKey) ?? ""))
		.sort((a, b) => rank(b).localeCompare(rank(a)) || (a.fp < b.fp ? -1 : 1)))
		if (!winner.has(r.external_id)) winner.set(r.external_id, r);
	const set = db.raw.prepare(
		`UPDATE items SET meta = json_set(meta, '$.review', ?) WHERE id = ?`,
	);
	for (const r of rows) {
		const review =
			winner.get(r.external_id) === r
				? (decided.get(r.fp)?.decision ?? "pending")
				: "superseded";
		if (review !== r.m.review) set.run(String(review), r.id);
	}
}

/**
 * A flyer already read, reprinted unchanged in a newer issue: its readings
 * belong to that issue too, so a sibling session the issue moved to a new
 * flyer does not retire them. No model call: the stored reading is reused.
 */
export function relist(db: Db, flyerUrl: string, sentAt: string): void {
	db.atomically(() => {
		const moved = db.raw
			.prepare(
				`UPDATE items SET meta = json_set(meta, '$.sent', ?1)
          WHERE item_type = 'event'
            AND document_id IN (SELECT id FROM documents WHERE url = ?2)
            AND json_extract(meta, '$.sent') < ?1`,
			)
			.run(sentAt, flyerUrl).changes;
		if (moved) reconcile(db);
	});
}

async function readFlyer(
	image: Buffer,
	contentType: string,
	sentDate: string,
	budgetMs: number,
): Promise<unknown> {
	const res = await chat(
		"vision",
		[
			{
				role: "user",
				content: [
					{ type: "text", text: flyerPrompt(sentDate) },
					{
						type: "image_url",
						image_url: {
							url: `data:${contentType};base64,${image.toString("base64")}`,
						},
					},
				],
			},
		],
		// Without "low" the model reasoned past 4096 tokens on a busy flyer
		// and returned nothing.
		{ jsonObject: true, maxTokens: 16_000, reasoningEffort: "low", budgetMs },
	);
	return parseJsonResponse(res.content);
}

/** Fetches, reads and archives one flyer; returns the number of events stored. */
async function ingestFlyer(
	ctx: ScraperContext,
	flyerUrl: string,
	mail: {
		sentDate: string;
		sentAt: string;
		subject: string;
		archiveUrl: string | null;
	},
	model: string,
	deadline: number,
): Promise<number | null> {
	const res = await ctx.fetchRaw(flyerUrl, {
		skipRobots: true,
		allowedHosts: ["mcusercontent.com"],
		// The robots exception covers only the embedded image URL itself.
		maxRedirectHops: 0,
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	// Budget taken after the download, so the vision call cannot overrun the
	// run; capped per flyer so one stalling flyer cannot starve the rest.
	const budgetMs = Math.min(deadline - Date.now(), FLYER_BUDGET_MS);
	if (budgetMs <= 0) throw new Error("run budget spent before the vision call");
	const raw = await readFlyer(
		res.body,
		res.contentType ?? "image/png",
		mail.sentDate,
		budgetMs,
	);
	// No envelope is a failed read (retried next run); an empty array is a
	// flyer with no dated events, archived like any other.
	if (!Array.isArray((raw as { events?: unknown })?.events))
		throw new Error("model reply has no events array");
	const { events, rejected, malformed, recentPast } = validateFlyerEvents(
		raw,
		mail.sentDate,
	);
	for (const r of rejected)
		ctx.note(
			`Dropped a malformed or out-of-range event from ${flyerUrl}: ${r}`,
		);
	if (!rejected.length && !events.length)
		ctx.note(`No dated events read from ${flyerUrl}; archived as eventless.`);
	// A malformed row is a bad read: archiving the flyer would lose that event
	// for good, so leave it unarchived and retry the whole flyer next run (a
	// flyer that keeps failing shows in the run error for a human to check).
	// Any row out of range is also treated as a bad read (a misread year), even
	// beside valid rows, unless it is a recent past session (a recap), which
	// is dropped and the flyer archived. malformed rows are never recentPast.
	if (recentPast < rejected.length)
		throw new Error(
			`${rejected.length} of ${rejected.length + events.length} extracted event(s) rejected` +
				(malformed ? ` (${malformed} malformed)` : ""),
		);
	// Document and events commit together, and the "already read" check is
	// repeated under the write lock: an interrupted run leaves no half-stored
	// flyer, and an overlapping run cannot reset an approval to pending.
	return ctx.atomically(() => {
		if (ctx.db.latestDocument(flyerUrl)) return null;
		const doc = ctx.ingestLocal(res.body, {
			url: flyerUrl,
			docType: "flyer",
			title: mail.subject,
			ext: flyerUrl.split(".").pop() ?? "png",
		});
		const items = events.map((e) =>
			flyerEventToItem(e, {
				sourceUrl: mail.archiveUrl ?? flyerUrl,
				flyerUrl,
				subject: mail.subject,
				sent: mail.sentAt,
				model,
			}),
		);
		for (const item of items)
			ctx.insertItem({ ...item, document_id: doc.documentId });
		reconcile(ctx.db);
		return items.length;
	});
}

async function run(ctx: ScraperContext): Promise<void> {
	const creds = mailboxCredentials();
	if (!creds) {
		ctx.note(
			"SKIPPED — no mailbox credentials (NIXLE_IMAP_USER / NIXLE_IMAP_PASSWORD in .env; " +
				"the museum newsletter arrives in the same mailbox as the Nixle alerts).",
		);
		return;
	}
	const sinceDays = parseInt(process.env.CYM_MAIL_SINCE_DAYS ?? "60", 10);
	const since = new Date(Date.now() - sinceDays * 86_400_000);
	const model = LLM_TASKS.vision.model;
	// This runs last inside the daily group's 30-minute unit, so an overrun
	// cannot starve the other scrapers. Past the deadline no new message or
	// flyer is started and the in-flight read is cut off; unread flyers are not
	// archived, so the next run picks them up.
	const deadline = Date.now() + RUN_BUDGET_MS;

	let messages = 0;
	let read = 0;
	let skipped = 0;
	let stored = 0;
	let deferred = 0;
	// Flyers found in the newest newsletter read this run. Zero means the
	// template changed (FLYER_RE no longer matches), which would otherwise look
	// like a healthy quiet run while the calendar empties.
	let newestFlyers: number | null = null;
	const failures: string[] = [];
	const why = (err: unknown) =>
		err instanceof Error ? err.message : String(err);
	await withAllMail(creds, async (client) => {
		const found = await client.search({ since, from: SENDER }, { uid: true });
		// Newest first: the current issue's flyers get the budget before
		// retries of older flyers that keep failing.
		for (const uid of found === false ? [] : found.sort((a, b) => b - a)) {
			// No new mailbox reads past the deadline either.
			if (Date.now() >= deadline) {
				deferred++;
				continue;
			}
			let flyers: string[];
			let meta: {
				sentDate: string;
				sentAt: string;
				subject: string;
				archiveUrl: string | null;
			};
			try {
				const msg = await client.fetchOne(
					String(uid),
					{ source: true },
					{ uid: true },
				);
				// biome-ignore lint/complexity/useOptionalChain: union member is `false`, not null/undefined
				if (!msg || !msg.source) continue;
				const mail = await simpleParser(msg.source);
				// IMAP FROM is a substring match; require the exact sender.
				if (
					mail.from?.value[0]?.address?.toLowerCase() !== SENDER.toLowerCase()
				)
					continue;
				messages++;
				const parts = newsletterParts(
					typeof mail.html === "string" ? mail.html : "",
				);
				flyers = parts.flyers;
				// UIDs descend, so the first message parsed is the newest.
				newestFlyers ??= flyers.length;
				meta = {
					sentAt: (mail.date ?? new Date()).toISOString(),
					sentDate: (mail.date ?? new Date()).toISOString().slice(0, 10),
					subject: (mail.subject ?? "").trim(),
					archiveUrl: parts.archiveUrl,
				};
			} catch (err) {
				failures.push(`message uid ${uid}: ${why(err)}`);
				continue;
			}
			for (const flyerUrl of flyers) {
				if (ctx.db.latestDocument(flyerUrl)) {
					relist(ctx.db, flyerUrl, meta.sentAt);
					skipped++;
					continue;
				}
				if (Date.now() >= deadline) {
					deferred++;
					continue;
				}
				try {
					const n = await ingestFlyer(ctx, flyerUrl, meta, model, deadline);
					if (n === null) skipped++;
					else {
						stored += n;
						read++;
					}
				} catch (err) {
					failures.push(`${flyerUrl}: ${why(err)}`);
				}
			}
		}
	});
	if (newestFlyers === 0)
		failures.push(
			"newest newsletter has no flyer images matching FLYER_RE (template or Mailchimp account change?)",
		);
	ctx.note(
		`${messages} newsletter(s) from ${SENDER} since ${since.toISOString().slice(0, 10)}: ` +
			`${read} new flyer(s) read with ${model}, ${skipped} already read, ` +
			`${stored} event(s) stored (held for approval: npm run cym:review)` +
			(deferred
				? `, ${deferred} flyer(s) or newsletter(s) left for next run (run budget of ${RUN_BUDGET_MS / 60_000} min spent). `
				: ". ") +
			"Flyer images fetched with robots skipped: they are the email's own embedded " +
			"images (mcusercontent.com), loaded as a mail client would.",
	);
	if (failures.length)
		throw new Error(
			`${failures.length} failure(s), retried next run: ${failures.join("; ")}`,
		);
}

const scraper: ScraperDef = {
	key: "cym-newsletter-mail",
	name: "Chino Youth Museum events via newsletter (email; flyers read by vision LLM, human-approved)",
	baseUrl: "https://chinoyouthmuseum.com",
	method: "email",
	run,
};

export default scraper;
