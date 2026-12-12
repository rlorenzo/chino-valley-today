import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildContext } from "../context.ts";
import { openDb } from "../db/index.ts";
import { fakeScraperContext } from "./__fixtures__/fake-context.ts";
import scraper, {
	CALENDAR_URL,
	extractNumberedItems,
	itemTitle,
	parseFilename,
} from "./chino-legistar-drop.ts";

// Excerpted from the real City Council agenda of 2026-12-01, as pdf-parse
// reads it: the closed session numbers 1-3, the consent calendar starts over
// at 1, and every page after the first opens with the running header.
const AGENDA = `CHINO CITY COUNCIL
TUESDAY, DECEMBER 1, 2026
REGULAR MEETING
AGENDA
-- 1 of 3 --
CHINO CITY COUNCIL
DECEMBER 1, 2026 2
CLOSED SESSION
1. CONFERENCE WITH LEGAL COUNSEL-EXISTING LITIGATION
Pursuant to paragraph (1) of subdivision (d) of Government Code Section 54956.9
Name of case: City of Chino v. Richardson, et al. (CIVRS2501694)
OPEN SESSION - 6:00 PM
CONSENT CALENDAR
At this time, members of the public may present testimony.
1. Warrants. Approve expenses as audited and within budget for warrants 7777925 to 7778116,
and Electronic Fund Transfers 527900E to 528033E, totaling $6,690,216.46.
2. Minutes. Approve Minutes for the Regular Meeting on November 17, 2026 (All Members
Present).
-- 2 of 3 --
CHINO CITY COUNCIL
DECEMBER 1, 2026 3
NEW BUSINESS
3. Award Construction Contract to Van Engineering, Inc. for TR271 - Intersection Improvements
(Moonspinner Street at West Preserve Loop). Award Construction Contract to Van Engineering,
Inc. for TR271.
Staff Report By: Michelle Chapman, CIP Engineering Manager
RECOMMENDATION: 1) Award a construction contract to Van Engineering, Inc. for $227,700
ADJOURN
The next Regular Meeting of the City Council will be held on Tuesday, December 15, 2026.
1. Not an item: after the adjournment.
-- 3 of 3 --
`;

const tmpDirs: string[] = [];
after(() => {
	for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function drop(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "chino-drop-"));
	tmpDirs.push(dir);
	for (const [name, text] of Object.entries(files))
		writeFileSync(join(dir, name), text);
	return dir;
}

async function withDropDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
	const prev = process.env.CVT_CHINO_DROP_DIR;
	process.env.CVT_CHINO_DROP_DIR = dir;
	try {
		return await fn();
	} finally {
		if (prev === undefined) delete process.env.CVT_CHINO_DROP_DIR;
		else process.env.CVT_CHINO_DROP_DIR = prev;
	}
}

async function runOn(dir: string) {
	const fake = fakeScraperContext({});
	return withDropDir(dir, () =>
		scraper.run(fake.ctx).then(
			() => ({ fake, threw: null as Error | null }),
			(err: Error) => ({ fake, threw: err }),
		),
	);
}

describe("parseFilename", () => {
	it("reads body, date and kind, and maps the body to Legistar's name", () => {
		const p = parseFilename(
			"chino-community-services-parks-recreation-commission-2026-11-23-minutes.pdf",
		);
		assert.deepEqual(p, {
			bodySlug: "community-services-parks-recreation-commission",
			bodyName: "Community Services, Parks and Recreation Commission",
			date: "2026-11-23",
			kind: "minutes",
			ext: "pdf",
		});
	});

	it("rejects unknown bodies, impossible dates and other shapes", () => {
		assert.match(
			parseFilename("chino-water-board-2026-12-01-agenda.pdf") as string,
			/unknown body/,
		);
		assert.match(
			parseFilename("chino-city-council-2026-02-31-agenda.pdf") as string,
			/not a real calendar date/,
		);
		assert.match(
			parseFilename("chino-city-council-2026-12-01-packet.pdf") as string,
			/does not match/,
		);
	});
});

describe("extractNumberedItems", () => {
	const items = extractNumberedItems(AGENDA);

	it("finds every item, across a numbering restart, and stops at adjournment", () => {
		assert.deepEqual(
			items.map((i) => [i.num, i.printed, i.section]),
			[
				[1, 1, "CLOSED SESSION"],
				[2, 1, "CONSENT CALENDAR"],
				[3, 2, "CONSENT CALENDAR"],
				[4, 3, "NEW BUSINESS"],
			],
		);
	});

	it("titles an item by its first sentence, past abbreviations", () => {
		assert.equal(items[1].title, "Warrants");
		assert.equal(
			items[3].title,
			"Award Construction Contract to Van Engineering, Inc. for TR271 - Intersection Improvements (Moonspinner Street at West Preserve Loop)",
		);
	});

	it("never carries a closed-session case caption into the title", () => {
		assert.equal(
			items[0].title,
			"CONFERENCE WITH LEGAL COUNSEL-EXISTING LITIGATION",
		);
		assert.equal(
			itemTitle("CONFERENCE WITH LEGAL COUNSEL Name of case: A v. B"),
			"CONFERENCE WITH LEGAL COUNSEL",
		);
	});

	it("drops running headers and page markers from bodies", () => {
		for (const i of items) {
			assert.doesNotMatch(
				i.body,
				/CHINO CITY COUNCIL|DECEMBER 1, 2026 \d|-- \d of/,
			);
		}
		assert.match(items[2].body, /\(All Members Present\)\.$/);
	});

	it("ignores a stray number that is not next in sequence", () => {
		const got = extractNumberedItems(
			"CONSENT CALENDAR\n1. Warrants. Pay them.\n3. Not next.\n2. Minutes. Approve.",
		);
		assert.deepEqual(
			got.map((i) => i.title),
			["Warrants", "Minutes"],
		);
		assert.match(got[0].body, /3\. Not next\./);
	});
	it("keeps a heading with prose a heading after a one-line all-caps item", () => {
		const items = extractNumberedItems(`CLOSED SESSION
1. CONFERENCE WITH LEGAL COUNSEL-EXISTING LITIGATION
CONSENT CALENDAR
At this time, members of the public may present testimony.
1. Warrants. Approve expenses.
2. Minutes. Approve minutes.
ADJOURN`);
		assert.deepEqual(
			items.map((i) => [i.section, i.title]),
			[
				["CLOSED SESSION", "CONFERENCE WITH LEGAL COUNSEL-EXISTING LITIGATION"],
				["CONSENT CALENDAR", "Warrants"],
				["CONSENT CALENDAR", "Minutes"],
			],
		);
	});

	it("keeps parsing past a session change, and stops only at the final adjournment", () => {
		const items = extractNumberedItems(`CLOSED SESSION
1. CONFERENCE WITH LEGAL COUNSEL-EXISTING
LITIGATION
Pursuant to paragraph (1) of subdivision (d) of Section 54956.9
ADJOURN TO OPEN SESSION
CONSENT CALENDAR
1. Warrants. Approve expenses.
ADJOURN
1. Not an item.`);
		assert.deepEqual(
			items.map((i) => [i.section, i.title]),
			[
				["CLOSED SESSION", "CONFERENCE WITH LEGAL COUNSEL-EXISTING LITIGATION"],
				["CONSENT CALENDAR", "Warrants"],
			],
		);
	});
});

describe("run", () => {
	it("rolls back a file cut off mid-ingest, so the next run reads it whole", async () => {
		const db = openDb(":memory:");
		const { ctx } = buildContext(db, scraper);
		const insert = ctx.insertItem;
		let calls = 0;
		ctx.insertItem = (item) => {
			if (++calls === 2) throw new Error("killed mid-file");
			return insert(item);
		};
		const dir = drop({ "chino-city-council-2026-12-01-agenda.txt": AGENDA });
		const count = (table: string) =>
			(
				db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n;
		await withDropDir(dir, async () => {
			await assert.rejects(scraper.run(ctx), /killed mid-file/);
			assert.equal(count("documents"), 0);
			assert.equal(ctx.counts.documentsNew, 0);
			assert.equal(ctx.counts.itemsNew, 0);
			ctx.insertItem = insert;
			await scraper.run(ctx);
			assert.equal(count("items"), 4);
		});
	});

	it("ingests agendas as agenda items and minutes as minutes items, linked to the calendar", async () => {
		const { fake, threw } = await runOn(
			drop({
				"chino-city-council-2026-12-01-agenda.txt": AGENDA,
				"chino-city-council-2026-12-01-minutes.txt": AGENDA.replace(
					"AGENDA\n",
					"MINUTES\n",
				),
			}),
		);
		assert.equal(threw, null);
		assert.equal(fake.ingested.length, 2);
		assert.equal(fake.requested.length, 0);
		const types = fake.items.map((i) => i.item_type);
		assert.equal(types.filter((t) => t === "agenda_item").length, 4);
		assert.equal(types.filter((t) => t === "minutes_item").length, 4);
		for (const i of fake.items) {
			assert.equal(i.source_url, CALENDAR_URL);
			assert.equal(i.occurred_at, "2026-12-01");
			assert.equal(
				(i.meta as Record<string, unknown>).eventBodyName,
				"City Council",
			);
		}
		assert.equal(
			(fake.items[1].meta as Record<string, unknown>).agendaNumber,
			"1",
		);
	});

	it("fails the run on a file whose text names another date", async () => {
		const { fake, threw } = await runOn(
			drop({ "chino-city-council-2026-11-17-agenda.txt": AGENDA }),
		);
		assert.match(
			threw?.message ?? "",
			/refusing to file it under the wrong meeting/,
		);
		assert.equal(fake.ingested.length, 0);
	});

	it("rejects an unreadable file and still ingests the rest", async () => {
		const dir = drop({ "chino-city-council-2026-12-01-agenda.txt": AGENDA });
		mkdirSync(join(dir, "chino-city-council-2026-12-15-agenda.pdf"));
		const { fake, threw } = await runOn(dir);
		assert.match(String(threw), /2026-12-15-agenda\.pdf: could not read/);
		assert.equal(fake.ingested.length, 1);
	});

	it("treats an empty drop directory as healthy", async () => {
		const { fake, threw } = await runOn(drop({}));
		assert.equal(threw, null);
		assert.match(fake.notes.join("\n"), /empty/);
	});
});
