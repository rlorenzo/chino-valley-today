// Chino meeting agendas and minutes, ingested from a local drop directory.
//
// The Legistar Web API (chino-legistar.ts) is the primary path for Chino. When
// it is unreachable, a person saves a meeting's agenda or minutes from
// chino.legistar.com in a browser and drops the file here. This scraper
// fetches nothing.
//
// FILE NAMING
//
//   chino-<body>-<YYYY-MM-DD>-(agenda|minutes).(pdf|txt)
//   e.g. chino-city-council-2026-12-01-agenda.pdf
//
// The date is cross-checked against the date the document opens with, and a
// contradiction rejects the file.
//
// WHAT COMES OUT
//
// Agenda files become `agenda_item`s and minutes files `minutes_item`s, one per
// numbered item. Both carry `eventBodyName` in meta, so a recap of a dropped
// meeting files under the same slug as one built from the API.
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import {
	MONTHS,
	readDropFile,
	readMinutesText,
	resolveDropDir,
} from "./chinohills-minutes.ts";
import type { ScraperContext, ScraperDef } from "./types.ts";

const dropDir = () =>
	resolveDropDir("CVT_CHINO_DROP_DIR", "data/incoming/chino-legistar");

// Slug -> Legistar EventBodyName, exactly as the API spells it.
export const BODIES: Record<string, string> = {
	"city-council": "City Council",
	"planning-commission": "Planning Commission",
	"community-services-parks-recreation-commission":
		"Community Services, Parks and Recreation Commission",
	"investment-advisory-committee": "Investment Advisory Committee",
	"infrastructure-streets-committee": "Infrastructure/Streets Committee",
	"economic-development-committee": "Economic Development Committee",
	"legislative-policy-committee": "Legislative Policy Committee",
};

// The reader-facing link for every dropped document. Nothing requests it.
export const CALENDAR_URL = "https://chino.legistar.com/Calendar.aspx";

const FILENAME_RE =
	/^chino-([a-z-]+?)-(\d{4}-\d{2}-\d{2})-(agenda|minutes)\.(pdf|txt)$/i;
const NAME_SHAPE = "chino-<body>-<YYYY-MM-DD>-(agenda|minutes).(pdf|txt)";

export interface ParsedName {
	bodySlug: string;
	bodyName: string;
	date: string;
	kind: "agenda" | "minutes";
	ext: "pdf" | "txt";
}

export function parseFilename(filename: string): ParsedName | string {
	const m = filename.match(FILENAME_RE);
	if (!m) return `filename does not match ${NAME_SHAPE}`;
	const bodySlug = m[1].toLowerCase();
	const bodyName = BODIES[bodySlug];
	if (!bodyName) {
		return `unknown body "${bodySlug}"; known bodies: ${Object.keys(BODIES).join(", ")}`;
	}
	const date = m[2];
	const [y, mo, d] = date.split("-").map(Number);
	const asDate = new Date(Date.UTC(y, mo - 1, d));
	if (asDate.getUTCMonth() !== mo - 1 || asDate.getUTCDate() !== d) {
		return `"${date}" is not a real calendar date`;
	}
	return {
		bodySlug,
		bodyName,
		date,
		kind: m[3].toLowerCase() as ParsedName["kind"],
		ext: m[4].toLowerCase() as ParsedName["ext"],
	};
}

export interface NumberedItem {
	/** Position in the document, 1-based: unique where printed numbers restart. */
	num: number;
	/** The number printed on the item. */
	printed: number;
	section: string | null;
	title: string;
	body: string;
}

// The meeting date is the first date the document states: the masthead
// ("TUESDAY, DECEMBER 1, 2026") comes before any item, and items do name other
// dates ("Approve Minutes for the Regular Meeting on November 17, 2026"). So
// the first date must match, not just any date, or an agenda saved under the
// previous meeting's date would pass.
export function mastheadDate(text: string): string | null {
	for (const m of text
		.toLowerCase()
		.matchAll(/([a-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/g)) {
		const mi = MONTHS.indexOf(m[1]);
		if (mi >= 0) {
			return `${m[3]}-${String(mi + 1).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
		}
	}
	return null;
}

const PAGE_MARKER = /^-- \d+ of \d+ --$/;
// The running header's second line: "DECEMBER 1, 2026 2" (date, page number).
const HEADER_DATE = /^[A-Z]+ \d{1,2}, \d{4} \d+$/;
const ITEM_START = /^(\d{1,2})\.\s+(.*)$/;
const isCaps = (l: string) => /[A-Z]{3}/.test(l) && !/[a-z]/.test(l);
// Words a period ends without ending the sentence ("Van Engineering, Inc. for").
const ABBREV =
	/\b(?:Inc|Co|Corp|Ltd|LLC|L\.P|No|Nos|St|Ave|Blvd|Dr|Mr|Mrs|Ms|Jr|Sr|vs|v)$/;

// The item's own name: its first sentence. Chino items read "N. Title.
// Description.", so the title is everything up to the first real full stop.
// A closed-session item has no such full stop; its name ends where the
// statutory citation begins, and must never run on into "Name of case:", which
// names the private parties (the bundle redacts that from bodies, not titles).
export function itemTitle(text: string): string {
	const head = text.split(/\s+(?:pursuant to|name of case:)/i)[0];
	for (const m of head.matchAll(/\.\s+(?=[A-Z0-9(])/g)) {
		const before = head.slice(0, m.index);
		if (!ABBREV.test(before)) return before.slice(0, 200);
	}
	return head.replace(/\.$/, "").slice(0, 200);
}

// Splits a Chino agenda or minutes into its numbered items, which sit under
// ALL-CAPS section headings ("CONSENT CALENDAR", "NEW BUSINESS"). Numbering
// runs on across sections but restarts at 1 after the closed session. Only the
// next number in sequence, or a 1 straight after a heading, starts an item, so
// a wrapped line that happens to begin "2." cannot. An item runs
// until the next item or the next section heading. Parsing stops at the final
// adjournment: after it come the clerk's posting declaration and signature.
// Validated against the City Council agenda of 2026-12-01 (15 items) and the
// Planning Commission agenda of 2026-11-18 (2 items).
export function extractNumberedItems(raw: string): NumberedItem[] {
	const lines = raw
		.split("\n")
		.map((l) => l.trim())
		.filter(
			(l, i, all) =>
				l !== "" &&
				!PAGE_MARKER.test(l) &&
				!HEADER_DATE.test(l) &&
				!(/^CHINO [A-Z ,&/]+$/.test(l) && HEADER_DATE.test(all[i + 1] ?? "")),
		);

	const items: Array<
		Omit<NumberedItem, "title" | "body"> & { text: string[] }
	> = [];
	let section: string | null = null;
	let current: (typeof items)[number] | null = null;
	let last = 0;
	for (const [i, l] of lines.entries()) {
		const m = l.match(ITEM_START);
		const n = Number(m?.[1]);
		if (m && (n === last + 1 || (n === 1 && current === null))) {
			last = n;
			current = { num: items.length + 1, printed: n, section, text: [m[2]] };
			items.push(current);
			continue;
		}
		if (isCaps(l)) {
			// "ADJOURN TO CLOSED SESSION" only changes session; items follow it.
			if (
				items.length > 0 &&
				/^ADJOURN/.test(l) &&
				!/\bTO (OPEN|CLOSED) SESSION/.test(l)
			)
				break;
			// An all-caps title that wraps ("CONFERENCE WITH LEGAL COUNSEL-EXISTING"
			// / "LITIGATION") continues its item when prose follows it and the next
			// numbered line keeps the count. A heading is followed directly by an
			// item or heading, or by prose then a count restart ("CONSENT CALENDAR"
			// / "At this time..." / "1.").
			// ponytail: a prose-carrying heading whose items keep the count, after a
			// one-line all-caps item, is still read as a title; list known headings
			// if a real agenda does that.
			if (current?.text.every(isCaps)) {
				const j = lines.findIndex(
					(x, k) => k > i && (ITEM_START.test(x) || isCaps(x)),
				);
				const n = lines[j]?.match(ITEM_START)?.[1];
				if (
					i + 1 < lines.length &&
					j !== i + 1 &&
					(n === undefined || Number(n) === last + 1)
				) {
					current.text.push(l);
					continue;
				}
			}
			section = l;
			current = null;
			continue;
		}
		current?.text.push(l);
	}

	return items.map(({ text, ...it }) => {
		const body = text.join(" ").replace(/\s+/g, " ").trim();
		return { ...it, title: itemTitle(body), body };
	});
}

const scraper: ScraperDef = {
	key: "chino-legistar-drop",
	name: "Chino agendas and minutes (hand-saved from Legistar)",
	baseUrl: "https://chino.legistar.com",
	method: "pdf",
	async run(ctx: ScraperContext) {
		const dir = dropDir();
		let filenames: string[];
		try {
			filenames = readdirSync(dir)
				.filter((f) => /\.(pdf|txt)$/i.test(f))
				.sort();
		} catch {
			ctx.note(`No drop directory at ${dir}; nothing to ingest.`);
			return;
		}
		if (filenames.length === 0) {
			ctx.note(`Drop directory ${dir} is empty; nothing to ingest.`);
			return;
		}

		const seenHash = ctx.db.raw.prepare(
			"SELECT id FROM documents WHERE content_hash = ? LIMIT 1",
		);
		const rejected: string[] = [];
		let ingested = 0;
		let skipped = 0;
		let itemsInserted = 0;

		for (const filename of filenames) {
			const parsed = parseFilename(filename);
			if (typeof parsed === "string") {
				rejected.push(`${filename}: ${parsed}`);
				continue;
			}
			const bytes = readDropFile(dir, filename);
			if (typeof bytes === "string") {
				rejected.push(`${filename}: ${bytes}`);
				continue;
			}
			if (seenHash.get(createHash("sha256").update(bytes).digest("hex"))) {
				skipped++;
				continue;
			}
			const read = await readMinutesText(bytes, parsed.ext);
			if (typeof read === "string") {
				rejected.push(`${filename}: ${read}`);
				continue;
			}
			const masthead = mastheadDate(read.text);
			if (!masthead) {
				ctx.note(
					`${filename}: no date found in the text, so ${parsed.date} rests on the filename alone.`,
				);
			} else if (masthead !== parsed.date) {
				rejected.push(
					`${filename}: filename says ${parsed.date} but the document is dated ` +
						`${masthead}; refusing to file it under the wrong meeting`,
				);
				continue;
			}

			const items = extractNumberedItems(read.text);
			if (items.length === 0) {
				ctx.note(
					`${filename}: archived (${read.numPages} pages) but no numbered items were parsed from it.`,
				);
			}
			// The document and its items commit together: the hash skip above must
			// only ever match a fully ingested file.
			ctx.atomically(() => {
				const { documentId } = ctx.ingestLocal(bytes, {
					url: CALENDAR_URL,
					docType: parsed.kind,
					ext: parsed.ext,
					title: `${parsed.bodyName} ${parsed.kind}, ${parsed.date}`,
					meetingDate: parsed.date,
				});
				for (const item of items) {
					const r = ctx.insertItem({
						document_id: documentId,
						source_url: CALENDAR_URL,
						item_type:
							parsed.kind === "agenda" ? "agenda_item" : "minutes_item",
						external_id: `${parsed.bodySlug}-${parsed.date}-${parsed.kind}-${item.num}`,
						title: item.title || `Item ${item.num}`,
						body: item.body,
						occurred_at: parsed.date,
						meta: {
							eventBodyName: parsed.bodyName,
							agendaNumber: String(item.printed),
							section: item.section,
							record: parsed.kind,
							sourceFile: filename,
						},
					});
					if (r.isNew) itemsInserted++;
				}
			});
			ingested++;
		}

		ctx.note(
			`Drop ingest from ${dir}: ${filenames.length} file(s) present, ${ingested} newly ` +
				`archived, ${skipped} already held, ${itemsInserted} new item(s), ${rejected.length} rejected.`,
		);
		// Rejections fail the run, so a bad drop cannot pass as a quiet success.
		if (rejected.length > 0) {
			throw new Error(
				`${rejected.length} file(s) rejected from ${dir}:\n  ${rejected.join("\n  ")}`,
			);
		}
	},
};

export default scraper;
