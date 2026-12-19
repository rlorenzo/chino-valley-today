// Meeting bundle assembly: gather everything the DB knows about one meeting
// (agenda items, votes, minutes, transcript segments) into a synthesis input whose
// every element carries a source_url. The bundle is the ONLY material the
// generator may draw from, and its URL set is the only citable set.
import type { Db } from "../db/index.ts";
import { isoWeekOf } from "../tiera/util.ts";
import { bodiesMatch } from "../utils/meeting-body.ts";
import { archiveUrl, licenseRowAnchor } from "./site-url.ts";

// What the meeting functions below actually touch. Narrower than Db so the
// site build, which holds a bare read-only node:sqlite handle and must never
// open the pipeline's writable one, can list targets for /health.
type ReadDb = Pick<Db, "raw">;

export interface BundleItem {
	title: string | null;
	body: string | null;
	sourceUrl: string;
	meta: Record<string, unknown>;
	occurredAt: string | null;
	/**
	 * sha256 of the archived bytes this item was read from — the address of the
	 * archive page that serves them (/source/<hash>/).
	 *
	 * Carried for every item, used where the source's own URL is not citable.
	 * Meeting items keep their Legistar permalinks, which are perfectly good
	 * human pages; ABC licence events do not have one at all.
	 */
	contentHash: string;
}

export interface MeetingBundle {
	targetKey: string; // e.g. 'chino-legistar:2026-07-21'
	sourceKey: string;
	bodyName: string;
	meetingDate: string; // ISO date
	agendaItems: BundleItem[];
	votes: BundleItem[];
	// Items split from the official minutes: what the body recorded doing,
	// as opposed to what the agenda said it would take up.
	minutesItems: BundleItem[];
	transcriptSegments: BundleItem[];
	allowedUrls: string[];
	inputCorpus: string;
}

interface RawItemRow {
	item_type: string;
	title: string | null;
	body: string | null;
	source_url: string;
	meta: string | null;
	occurred_at: string | null;
	content_hash: string;
}

function toBundleItem(r: RawItemRow): BundleItem {
	let meta: Record<string, unknown> = {};
	if (r.meta) {
		try {
			meta = JSON.parse(r.meta) as Record<string, unknown>;
		} catch {
			// leave empty
		}
	}
	return {
		title: r.title,
		body: r.body ? redactCaseCaptions(r.body) : r.body,
		sourceUrl: r.source_url,
		meta,
		occurredAt: r.occurred_at,
		contentHash: r.content_hash,
	};
}

// Closed-session agenda items carry "Name of case: X v. Y" with the private
// parties to a lawsuit. Neither the writer nor the name gate should ever see
// them: the bake-off (2026-11-01) had 5 of 10 Chino recaps print the caption.
function redactCaseCaptions(text: string): string {
	return text.replace(
		/(name of case:)[^\n]*/gi,
		"$1 [withheld: pending legal matter]",
	);
}

// Public commenters often read their home address into the record, so
// transcript text loses street addresses before the writer sees it. An address
// the meeting's agenda or minutes also carry is a project site and stays:
// `official` is that text, matched on house number + first street word, since
// captions spell "13250 central ave" where the agenda has "13250 Central Avenue".
// ponytail: digits only; spelled-out house numbers ("twelve thirty") get through.
const STREET_ADDRESS_RE =
	/\b(\d{2,6})\s+(?:[nsew]\.?\s+)?([a-z]+)\s+(?:[a-z]+\s+){0,2}(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|way|boulevard|blvd|place|pl|circle|cir|parkway|pkwy|terrace|trail)\b\.?/gi;

export function redactStreetAddresses(text: string, official = ""): string {
	let allowed: Set<string> | undefined;
	return text.replace(STREET_ADDRESS_RE, (match, num: string, word: string) => {
		// Per line, so "Resolution 5521\nWalnut Avenue ..." is not an address.
		allowed ??= new Set(
			official
				.split("\n")
				.flatMap((line) => Array.from(line.matchAll(STREET_ADDRESS_RE)))
				.map((m) => `${m[1]} ${m[2]}`.toLowerCase()),
		);
		return allowed.has(`${num} ${word}`.toLowerCase())
			? match
			: "[address removed]";
	});
}

// A section's sources in precedence order: the first key with items for the
// date supplies all of them, so a fallback source never doubles the primary.
type Slot = { keys: string[]; type: string } | null;

const bodyOf = (it: BundleItem): string | undefined => {
	const b = it.meta.eventBodyName ?? it.meta.body;
	return typeof b === "string" && b.trim() ? b.trim() : undefined;
};
// With `body`, rows naming a different body are dropped before precedence
// applies; rows naming no body (votes, transcripts) always stay.
function itemsFor(
	db: ReadDb,
	slot: Slot,
	isoDate: string,
	body?: string,
): BundleItem[] {
	if (!slot) return [];
	const stmt = db.raw.prepare(
		`SELECT i.item_type, i.title, i.body, i.source_url, i.meta, i.occurred_at,
              d.content_hash
       FROM items i JOIN documents d ON i.document_id = d.id JOIN sources s ON d.source_id = s.id
       WHERE s.key = ? AND i.item_type = ? AND substr(COALESCE(i.occurred_at, d.meeting_date, ''), 1, 10) = ?
       ORDER BY i.id`,
	);
	for (const key of slot.keys) {
		const rows = (stmt.all(key, slot.type, isoDate) as unknown as RawItemRow[])
			.map(toBundleItem)
			.filter((it) => {
				const b = bodyOf(it);
				return !body || !b || bodiesMatch(b, body);
			});
		if (rows.length > 0) return rows;
	}
	return [];
}

// A recap target = a (city bundle) where at least an agenda or a transcript
// exists for the date. Transcript and agenda sources differ per city, so each
// target declares which source keys feed which section.
const TARGET_SHAPES: Array<{
	sourceKey: string; // primary key used in targetKey + display
	bodyName: string; // default; refined from agenda-item meta when available
	cityPrefix?: string;
	agenda: Slot;
	votes: Slot;
	minutes: Slot;
	transcript: Slot;
}> = [
	{
		sourceKey: "chino-legistar",
		bodyName: "Chino City Council",
		cityPrefix: "Chino",
		// Hand-saved agendas fill in when the Web API cannot.
		agenda: {
			keys: ["chino-legistar", "chino-legistar-drop"],
			type: "agenda_item",
		},
		votes: { keys: ["chino-legistar"], type: "vote" },
		// The API carries outcomes on agenda items and votes; hand-saved minutes
		// carry them as text.
		minutes: { keys: ["chino-legistar-drop"], type: "minutes_item" },
		transcript: {
			keys: ["chino-youtube-captions"],
			type: "transcript_segment",
		}, // chinotv3 channel
	},
	{
		sourceKey: "chinohills-swagit",
		bodyName: "Chino Hills City Council",
		cityPrefix: "Chino Hills",
		agenda: { keys: ["chinohills-agendas"], type: "agenda_item" },
		votes: null, // not parsed out of the minutes yet; see chinohills-minutes.ts
		minutes: { keys: ["chinohills-minutes"], type: "agenda_item" }, // hand-dropped from Laserfiche
		transcript: { keys: ["chinohills-swagit"], type: "transcript_segment" },
	},
	{
		sourceKey: "youtube-captions",
		bodyName: "CVUSD Board of Education",
		agenda: { keys: ["cvusd-board"], type: "agenda_item" }, // empty today (robots-blocked PDFs); listing events excluded — not agenda content
		votes: null,
		minutes: null,
		transcript: { keys: ["youtube-captions"], type: "transcript_segment" },
	},
];

export function listRecapTargets(
	db: ReadDb,
	opts: { since?: string } = {},
): Array<{
	targetKey: string;
	bodyName: string;
	meetingDate: string;
	counts: Record<string, number>;
}> {
	const out: Array<{
		targetKey: string;
		bodyName: string;
		meetingDate: string;
		counts: Record<string, number>;
	}> = [];
	for (const shape of TARGET_SHAPES) {
		// Dates come from exactly the (source, type) pairs assembleBundle reads
		// for its non-empty check; votes alone never make a target.
		const pairs = [shape.agenda, shape.minutes, shape.transcript].flatMap(
			(slot) => (slot ? slot.keys.map((key) => [key, slot.type]) : []),
		);
		const dateRows = db.raw
			.prepare(
				`SELECT DISTINCT substr(COALESCE(i.occurred_at, d.meeting_date, ''), 1, 10) AS day
         FROM items i JOIN documents d ON i.document_id = d.id JOIN sources s ON d.source_id = s.id
         WHERE (${pairs.map(() => "(s.key = ? AND i.item_type = ?)").join(" OR ")})
           AND day != '' AND day >= ? ORDER BY day DESC`,
			)
			.all(...pairs.flat(), opts.since ?? "") as unknown as Array<{
			day: string;
		}>;
		for (const { day } of dateRows) {
			const bundle = assembleBundle(db, shape.sourceKey, day);
			if (!bundle) continue;
			out.push({
				targetKey: bundle.targetKey,
				bodyName: bundle.bodyName,
				meetingDate: day,
				counts: {
					agendaItems: bundle.agendaItems.length,
					votes: bundle.votes.length,
					minutesItems: bundle.minutesItems.length,
					transcriptSegments: bundle.transcriptSegments.length,
				},
			});
		}
	}
	return out;
}

// The slug a target's recap is filed under. recap.ts writes it and
// recap-status.ts looks for it, so the rule lives in one place: a drift between
// them would count an already-recapped meeting as ready forever.
export function recapSlug(bodyName: string, meetingDate: string): string {
	const body = bodyName
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	return `${meetingDate}-${body}-recap`;
}

export function assembleBundle(
	db: ReadDb,
	sourceKey: string,
	isoDate: string,
): MeetingBundle | null {
	const shape = TARGET_SHAPES.find((s) => s.sourceKey === sourceKey);
	if (!shape) return null;
	// One meeting per bundle. When two bodies met that day, the first agenda
	// (else minutes) item picks the body and every slot keeps only its rows, so
	// one body's minutes never pass as another's.
	// ponytail: the other body that day gets no recap; make targets per
	// (date, body) if same-day meetings become common.
	const first =
		itemsFor(db, shape.agenda, isoDate)[0] ??
		itemsFor(db, shape.minutes, isoDate)[0];
	const body = first && bodyOf(first);
	const agendaItems = itemsFor(db, shape.agenda, isoDate, body);
	const votes = itemsFor(db, shape.votes, isoDate, body);
	const minutesItems = itemsFor(db, shape.minutes, isoDate, body);
	const official = [...agendaItems, ...minutesItems]
		.map((it) => `${it.title ?? ""}\n${it.body ?? ""}`)
		.join("\n");
	const transcriptSegments = itemsFor(db, shape.transcript, isoDate, body).map(
		(it) => ({
			...it,
			body: it.body && redactStreetAddresses(it.body, official),
		}),
	);
	if (
		agendaItems.length === 0 &&
		minutesItems.length === 0 &&
		transcriptSegments.length === 0
	)
		return null;

	// The shape's bodyName is a default: a date can belong to a different body
	// on the same platform (Legistar hosts Planning Commission too), so prefer
	// the body name the agenda items themselves carry.
	let bodyName = shape.bodyName;
	if (body) {
		bodyName =
			shape.cityPrefix &&
			!body.toLowerCase().includes(shape.cityPrefix.toLowerCase())
				? `${shape.cityPrefix} ${body}`
				: body;
	}

	const allowedUrls = [
		...new Set(
			[...agendaItems, ...votes, ...minutesItems, ...transcriptSegments].map(
				(i) => i.sourceUrl,
			),
		),
	];
	const corpusParts: string[] = [bodyName, isoDate];
	for (const it of [
		...agendaItems,
		...votes,
		...minutesItems,
		...transcriptSegments,
	]) {
		if (it.title) corpusParts.push(it.title);
		if (it.body) corpusParts.push(it.body);
		for (const v of Object.values(it.meta)) {
			if (typeof v === "string" || typeof v === "number")
				corpusParts.push(String(v));
		}
	}
	return {
		targetKey: `${shape.sourceKey}:${isoDate}`,
		sourceKey: shape.sourceKey,
		bodyName,
		meetingDate: isoDate,
		agendaItems,
		votes,
		minutesItems,
		transcriptSegments,
		allowedUrls,
		inputCorpus: corpusParts.join("\n"),
	};
}

// Render the bundle as the generator's user-message payload: numbered source
// list up front, then sections. Sources are the contract — the prompt forbids
// citing anything else.
export function renderBundleForPrompt(
	b: MeetingBundle,
	opts: { maxTranscriptChars?: number } = {},
): string {
	const lines: string[] = [];
	lines.push(`# Meeting: ${b.bodyName} — ${b.meetingDate}`);
	lines.push(
		"",
		"## Citable source URLs (the ONLY URLs you may link; cite as inline markdown links, never shorthand):",
	);
	for (const u of b.allowedUrls) lines.push(`- ${u}`);

	if (b.agendaItems.length) {
		lines.push("", "## Agenda items (verbatim):");
		for (const it of b.agendaItems) {
			lines.push(
				`- ${it.title ?? "(untitled)"}${it.meta.agendaNumber ? ` [item ${it.meta.agendaNumber}]` : ""}`,
			);
			lines.push(`  source: ${it.sourceUrl}`);
			if (it.body) lines.push(`  detail: ${it.body.slice(0, 500)}`);
			const action = it.meta.actionText ?? it.meta.passedFlag;
			if (action !== undefined && action !== null)
				lines.push(`  action: ${String(action)}`);
		}
	}
	if (b.votes.length) {
		lines.push("", "## Recorded votes:");
		for (const v of b.votes) {
			lines.push(`- ${v.title ?? ""} ${JSON.stringify(v.meta)}`);
			lines.push(`  source: ${v.sourceUrl}`);
		}
	}
	if (b.minutesItems.length) {
		lines.push(
			"",
			"## Minutes (the official record of what the body did; verbatim):",
		);
		for (const it of b.minutesItems) {
			lines.push(`- ${it.title ?? "(untitled)"}`);
			lines.push(`  source: ${it.sourceUrl}`);
			if (it.body) lines.push(`  detail: ${it.body}`);
		}
	}
	if (b.transcriptSegments.length) {
		lines.push(
			"",
			"## Transcript (machine-generated; names may be misrecognized — never introduce a name that appears ONLY here):",
		);
		const cap = opts.maxTranscriptChars ?? 400_000;
		let used = 0;
		for (const t of b.transcriptSegments) {
			const line = `[${t.sourceUrl}] ${t.body ?? ""}`;
			used += line.length;
			if (used > cap) {
				lines.push(`(transcript truncated at ${cap} chars)`);
				break;
			}
			lines.push(line);
		}
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Business-tracker bundle (Tier B weekly narrative): ABC license events plus
// business-relevant chino-legistar planning items for one ISO week. The shape
// extends MeetingBundle so the existing Gate 2 judge path works unchanged —
// all week items ride in agendaItems for the judge's render; the generator
// gets its own renderBusinessBundleForPrompt with honest section labels.
// ---------------------------------------------------------------------------

export interface BusinessBundle extends MeetingBundle {
	isoWeek: string;
	licenseEvents: BundleItem[];
	planningItems: BundleItem[];
}

// ISO week of a stored occurred_at, computed on UTC calendar fields (a
// date-only string parses as UTC midnight, so it maps to its own week).
// A naive datetime (no zone suffix) would parse as machine-LOCAL time and
// shift items into adjacent weeks depending on the server's timezone, so it
// is anchored to UTC before parsing.
const NAIVE_DATETIME_RE =
	/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

export function isoWeekOfOccurredAt(occurredAt: string | null): string | null {
	if (!occurredAt) return null;
	const anchored = NAIVE_DATETIME_RE.test(occurredAt)
		? `${occurredAt.replace(" ", "T")}Z`
		: occurredAt;
	const d = new Date(anchored);
	if (Number.isNaN(d.getTime())) return null;
	return isoWeekOf(d);
}

// Planning items that bear on local business activity. Deliberately narrow:
// a miss keeps an item out of one weekly roundup, but a loose match drags
// unrelated council business into the synthesis input.
const BUSINESS_RELEVANCE_RES = [
	/conditional use permit/i,
	/\bzoning\b/i,
	/\bzone change\b/i,
	/\brezon\w*/i,
	/\blicens\w*/i,
	/development agreement/i,
];

export function isBusinessRelevant(
	title: string | null,
	body: string | null,
): boolean {
	const text = `${title ?? ""}\n${body ?? ""}`;
	return BUSINESS_RELEVANCE_RES.some((re) => re.test(text));
}

const BUSINESS_SOURCES = {
	licenses: { key: "abc-licenses", type: "license_event" },
	planning: { key: "chino-legistar", type: "agenda_item" },
} as const;

function weekItemsFor(
	db: Db,
	sourceKey: string,
	itemType: string,
	isoWeek: string,
): BundleItem[] {
	const rows = db.raw
		.prepare(
			`SELECT i.item_type, i.title, i.body, i.source_url, i.meta, i.occurred_at,
              d.content_hash
       FROM items i JOIN documents d ON i.document_id = d.id JOIN sources s ON d.source_id = s.id
       WHERE s.key = ? AND i.item_type = ? ORDER BY i.occurred_at, i.id`,
		)
		.all(sourceKey, itemType) as unknown as RawItemRow[];
	return rows
		.filter((r) => isoWeekOfOccurredAt(r.occurred_at) === isoWeek)
		.map(toBundleItem);
}

export function listBusinessWeeks(db: Db): Array<{
	isoWeek: string;
	counts: { licenseEvents: number; planningItems: number };
}> {
	const counts = new Map<
		string,
		{ licenseEvents: number; planningItems: number }
	>();
	const bump = (
		week: string | null,
		field: "licenseEvents" | "planningItems",
	) => {
		if (!week) return;
		const c = counts.get(week) ?? { licenseEvents: 0, planningItems: 0 };
		c[field]++;
		counts.set(week, c);
	};
	const all = (k: { key: string; type: string }) =>
		db.raw
			.prepare(
				`SELECT i.item_type, i.title, i.body, i.source_url, i.meta, i.occurred_at
         FROM items i JOIN documents d ON i.document_id = d.id JOIN sources s ON d.source_id = s.id
         WHERE s.key = ? AND i.item_type = ? ORDER BY i.id`,
			)
			.all(k.key, k.type) as unknown as RawItemRow[];
	for (const r of all(BUSINESS_SOURCES.licenses))
		bump(isoWeekOfOccurredAt(r.occurred_at), "licenseEvents");
	for (const r of all(BUSINESS_SOURCES.planning)) {
		if (isBusinessRelevant(r.title, r.body))
			bump(isoWeekOfOccurredAt(r.occurred_at), "planningItems");
	}
	return [...counts.entries()]
		.map(([isoWeek, c]) => ({ isoWeek, counts: c }))
		.sort((a, b) => (a.isoWeek < b.isoWeek ? 1 : -1));
}

// Natural-language rendering of a license_event's meta record. This text
// becomes the item's BODY, which is (a) the generator's source detail,
// (b) the judge's only view of the record (renderBundleForPrompt shows
// title/source/body, never meta), and (c) grounding for the name/number
// gates via inputCorpus — all three must see the same facts, so the text is
// built once here. URL-valued meta (attempted_detail_url) is deliberately
// excluded: the only URLs in any prompt must be the citable ones.
export function licenseEventDetail(
	meta: Record<string, unknown>,
): string | null {
	const s = (k: string): string | null => {
		const v = meta[k];
		if (typeof v === "number") return String(v);
		return typeof v === "string" && v.trim() ? v.trim() : null;
	};
	const parts: string[] = [];
	const licenseNo = s("license_no");
	const licenseType = s("license_type");
	if (licenseNo)
		parts.push(
			`License ${licenseNo}${licenseType ? ` (Type ${licenseType})` : ""}.`,
		);
	const status = s("status");
	if (status) {
		const reportKind =
			meta.report_type === "new_applications"
				? "new-applications"
				: "status-change";
		const reportDate = s("report_date");
		parts.push(
			`Status: ${status}, per the California ABC ${reportKind} report${reportDate ? ` dated ${reportDate}` : ""}.`,
		);
	}
	// Licensee and DBA go in ONE clause, never two adjacent sentences. Rendered
	// as "Licensee: X. Doing business as Y." a generator read the second sentence
	// as attaching to the nearest noun phrase and inverted the relationship,
	// publishing "LATIMEX MARKET, doing business as STOOPS, JEFFREY D" — the
	// business named as the operator of the person. No Gate 1 validator catches
	// that: both names are in the corpus and only their relationship is wrong.
	// Binding them syntactically makes the inversion unavailable rather than
	// merely discouraged.
	const primary = s("primary_name");
	const dba = s("dba");
	if (primary && dba)
		parts.push(`Licensee: ${primary}, doing business as ${dba}.`);
	else if (primary) parts.push(`Licensee: ${primary}.`);
	else if (dba) parts.push(`Doing business as: ${dba}.`);
	const premises = s("premises_address");
	if (premises) parts.push(`Premises: ${premises}.`);
	const issued = s("original_issue_date");
	if (issued) parts.push(`Original issue date ${issued}.`);
	const expiry = s("expiry_date");
	if (expiry) parts.push(`Expiration date ${expiry}.`);
	const transfer = s("transfer_from_to");
	if (transfer) parts.push(`Transfer from/to: ${transfer}.`);
	return parts.length ? parts.join(" ") : null;
}

export function assembleBusinessBundle(
	db: Db,
	isoWeek: string,
): BusinessBundle | null {
	// THE CITABLE URL FOR A LICENCE EVENT IS THE ARCHIVE PAGE.
	//
	// Its source_url is the daily report page, which is not date-stable: fetched
	// with no query string it renders whatever report abc.ca.gov currently
	// treats as current, and any query string is 301-stripped at the edge, so
	// there is no per-report and no per-licence URL. A narrative published on
	// Tuesday cited a page that by Wednesday showed a different day entirely.
	//
	// Substituted here rather than in toBundleItem because the meeting bundles
	// share that function and their Legistar permalinks are good human pages
	// that should keep being cited. This also puts the archive URL into
	// allowedUrls below, which is what the citation gate checks a draft against,
	// so the generator can only cite what resolves.
	const licenseEvents = weekItemsFor(
		db,
		BUSINESS_SOURCES.licenses.key,
		BUSINESS_SOURCES.licenses.type,
		isoWeek,
	)
		.map((it) => (it.body ? it : { ...it, body: licenseEventDetail(it.meta) }))
		.map((it) => ({
			...it,
			sourceUrl: archiveUrl(
				it.contentHash,
				licenseRowAnchor(it.meta.row_index),
			),
		}));
	const planningItems = weekItemsFor(
		db,
		BUSINESS_SOURCES.planning.key,
		BUSINESS_SOURCES.planning.type,
		isoWeek,
	).filter((it) => isBusinessRelevant(it.title, it.body));
	if (licenseEvents.length === 0 && planningItems.length === 0) return null;

	const allItems = [...licenseEvents, ...planningItems];
	const allowedUrls = [...new Set(allItems.map((i) => i.sourceUrl))];
	const bodyName = "Chino Valley business activity";
	const corpusParts: string[] = [bodyName, isoWeek];
	for (const it of allItems) {
		if (it.title) corpusParts.push(it.title);
		if (it.body) corpusParts.push(it.body);
		for (const v of Object.values(it.meta)) {
			if (typeof v === "string" || typeof v === "number")
				corpusParts.push(String(v));
		}
	}
	return {
		targetKey: `business:${isoWeek}`,
		sourceKey: "business-tracker",
		bodyName,
		meetingDate: isoWeek, // week label rides in the MeetingBundle date slot
		agendaItems: allItems,
		votes: [],
		minutesItems: [],
		transcriptSegments: [],
		allowedUrls,
		inputCorpus: corpusParts.join("\n"),
		isoWeek,
		licenseEvents,
		planningItems,
	};
}

// Generator payload for the weekly narrative. Record facts arrive via each
// item's body (license events carry the synthesized licenseEventDetail text);
// raw meta is never rendered — its snake_case keys are not in inputCorpus and
// the generator echoing one as prose ("License No.") trips the name gate —
// and the only URLs the generator ever sees are the citable ones.
export function renderBusinessBundleForPrompt(b: BusinessBundle): string {
	const lines: string[] = [];
	lines.push(`# Chino Valley business activity — ISO week ${b.isoWeek}`);
	lines.push(
		"",
		"## Citable source URLs (the ONLY URLs you may link; cite as inline markdown links, never shorthand):",
	);
	for (const u of b.allowedUrls) lines.push(`- ${u}`);

	const pushItem = (it: BundleItem) => {
		lines.push(`- ${it.title ?? "(untitled)"}`);
		lines.push(`  source: ${it.sourceUrl}`);
		if (it.body) lines.push(`  detail: ${it.body.slice(0, 500)}`);
	};
	if (b.licenseEvents.length) {
		lines.push("", "## ABC license events (verbatim record fields):");
		b.licenseEvents.forEach(pushItem);
	}
	if (b.planningItems.length) {
		lines.push("", "## Business-relevant planning/agenda items (verbatim):");
		b.planningItems.forEach(pushItem);
	}
	return lines.join("\n");
}
