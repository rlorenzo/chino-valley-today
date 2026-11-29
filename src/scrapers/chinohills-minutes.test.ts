import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fakeScraperContext } from "./__fixtures__/fake-context.ts";
import scraper, {
	dateCorroboration,
	extractMinutesItems,
	parseFilename,
	readMinutesText,
} from "./chinohills-minutes.ts";

// A real, parseable PDF built in-process. The alternative was checking a
// binary fixture into the repo, or reading one out of data/raw — which is
// gitignored, so those tests would pass on this machine and fail in CI.
function makePdf(lines: string[]): Buffer {
	const esc = (s: string) => s.replace(/([\\()])/g, "\\$1");
	const content = `BT /F1 12 Tf 72 720 Td 14 TL\n${lines
		.map((l) => `(${esc(l)}) Tj T*`)
		.join("\n")}\nET`;
	const objs = [
		"<</Type/Catalog/Pages 2 0 R>>",
		"<</Type/Pages/Kids[3 0 R]/Count 1>>",
		"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
		`<</Length ${content.length}>>\nstream\n${content}\nendstream`,
		"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
	];
	let out = "%PDF-1.4\n";
	const offsets: number[] = [];
	objs.forEach((o, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(out, "latin1");
}

const tmpDirs: string[] = [];
function dropWith(files: Record<string, Buffer | string>): string {
	const dir = mkdtempSync(join(tmpdir(), "cvt-minutes-"));
	tmpDirs.push(dir);
	for (const [name, body] of Object.entries(files)) {
		writeFileSync(
			join(dir, name),
			typeof body === "string" ? Buffer.from(body, "utf8") : body,
		);
	}
	return dir;
}

async function runOn(dir: string) {
	const fake = fakeScraperContext({});
	const prev = process.env.CVT_MINUTES_DROP_DIR;
	process.env.CVT_MINUTES_DROP_DIR = dir;
	try {
		await scraper.run(fake.ctx);
		return { fake, threw: null as Error | null };
	} catch (err) {
		return { fake, threw: err as Error };
	} finally {
		if (prev === undefined) delete process.env.CVT_MINUTES_DROP_DIR;
		else process.env.CVT_MINUTES_DROP_DIR = prev;
	}
}

after(() => {
	for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const COUNCIL_MINUTES = [
	"CITY OF CHINO HILLS",
	"August 11, 2026",
	"REGULAR MEETING",
	"CONVENE MEETING AND ROLL CALL [00:10]",
	"The meeting was called to order at 7:00 p.m.",
	"CONSENT CALENDAR [01:00]",
	"Approved as submitted.",
	"PUBLIC HEARING [05:00]",
	"Villa Borba tract map extension.",
];

// The real City Council minutes of 2026-08-11, captured from WebLink's text
// mode: pages 1-8, cut before page 9 (DocuSign's envelope certificate, which
// names a staff email and IP address and is not ours to republish).
const REAL_MINUTES = readFileSync(
	join(
		import.meta.dirname,
		"__fixtures__",
		"chinohills-cc-minutes-2026-08-11.txt",
	),
	"utf8",
);

describe("parseFilename", () => {
	it("parses a well-formed name into body, url and date", () => {
		const p = parseFilename("chinohills-city-council-2026-08-11-minutes.pdf");
		assert.ok(typeof p !== "string", `expected a parse, got: ${p}`);
		assert.equal(p.bodySlug, "city-council");
		assert.equal(p.bodyName, "City Council");
		assert.equal(p.date, "2026-08-11");
		assert.equal(
			p.minutesUrl,
			"https://publicportal.chinohills.org/WebLink/Browse.aspx?startid=66925",
		);
	});

	it("gives each body its own minutes folder url", () => {
		const a = parseFilename(
			"chinohills-planning-commission-2026-08-11-minutes.pdf",
		);
		const b = parseFilename(
			"chinohills-public-art-committee-2026-08-11-minutes.pdf",
		);
		assert.ok(typeof a !== "string" && typeof b !== "string");
		assert.notEqual(a.minutesUrl, b.minutesUrl);
		assert.equal(
			a.minutesUrl,
			"https://publicportal.chinohills.org/WebLink/Browse.aspx?id=3943&dbid=0&repo=CoCH",
		);
		assert.equal(
			b.minutesUrl,
			"https://publicportal.chinohills.org/WebLink/Browse.aspx?id=348679&dbid=0&repo=CoCH",
		);
	});

	it("rejects an unknown body rather than inventing a url for it", () => {
		const p = parseFilename("chinohills-water-board-2026-08-11-minutes.pdf");
		assert.equal(typeof p, "string");
		assert.match(p as string, /unknown body "water-board"/);
	});

	it("rejects a date the calendar does not have", () => {
		// Would otherwise reach occurred_at and sort wrong forever.
		const p = parseFilename("chinohills-city-council-2026-02-31-minutes.pdf");
		assert.equal(typeof p, "string");
		assert.match(p as string, /not a real calendar date/);
	});

	it("rejects a name that is not the agreed shape", () => {
		for (const bad of [
			"minutes.pdf",
			"chinohills-city-council-minutes.pdf",
			"chinohills-city-council-08-11-2026-minutes.pdf",
			"chinohills-city-council-2026-08-11-agenda.pdf",
		]) {
			assert.equal(typeof parseFilename(bad), "string", `should reject ${bad}`);
		}
	});
});

describe("dateCorroboration", () => {
	it("accepts text whose date matches the filename", () => {
		const r = dateCorroboration(
			"CITY COUNCIL MINUTES August 11, 2026",
			"2026-08-11",
		);
		assert.equal(r.ok, true);
		assert.ok(r.found.includes("2026-08-11"));
	});

	it("accepts the day-first long form", () => {
		const r = dateCorroboration("Minutes of 11 August 2026", "2026-08-11");
		assert.equal(r.ok, true);
	});

	it("rejects text that names a different meeting date", () => {
		// The failure that matters: a mis-renamed file filing minutes under the
		// wrong meeting is worse than having no minutes at all.
		const r = dateCorroboration(
			"CITY COUNCIL MINUTES August 11, 2026",
			"2026-09-08",
		);
		assert.equal(r.ok, false);
		assert.deepEqual(r.found, ["2026-08-11"]);
	});

	it("passes when no date can be read at all", () => {
		// Scanned/image-only minutes OCR to nothing; absence is not contradiction.
		const r = dateCorroboration("\f\f", "2026-08-11");
		assert.equal(r.ok, true);
		assert.deepEqual(r.found, []);
	});
});

describe("readMinutesText", () => {
	it("reads .txt as-is and counts its page markers", async () => {
		const read = await readMinutesText(Buffer.from(REAL_MINUTES), "txt");
		assert.ok(typeof read !== "string");
		assert.equal(read.text, REAL_MINUTES);
		assert.equal(read.numPages, 8);
	});

	it("rejects HTML saved as .txt and non-PDF bytes saved as .pdf", async () => {
		const html = Buffer.from("  <!DOCTYPE html><html></html>");
		assert.match(String(await readMinutesText(html, "txt")), /looks like HTML/);
		assert.match(String(await readMinutesText(html, "pdf")), /not a PDF/);
	});
});

describe("extractMinutesItems", () => {
	it("splits the real 2026-08-11 minutes at every heading, checked by eye", () => {
		const items = extractMinutesItems(REAL_MINUTES);
		assert.equal(items.length, 31);
		assert.deepEqual(
			items.map((i) => i.num),
			Array.from({ length: 31 }, (_, i) => i + 1),
		);
		const titles = items.map((i) => i.title);
		assert.equal(titles[0], "CONVENE MEETING AND ROLL CALL");
		assert.equal(titles.at(-1), "ADJOURN IN MEMORIAM");
		// A consent item is its own entry, not folded into CONSENT CALENDAR.
		const payments = items.find((i) => i.title === "PAYMENT REGISTER");
		assert.match(payments?.body ?? "", /\$6,882,362\.17/);
		// A heading wrapped across two lines is joined.
		assert.ok(
			titles.includes(
				"MEASURE I FIVE-YEAR CAPITAL IMPROVEMENT PLAN - RESOLUTIONS ADOPTED",
			),
		);
		// A timestamped heading straight after a page break, with no blank line.
		const closed = items.find(
			(i) => i.title === "ANNOUNCEMENT OF ACTION TAKEN IN CLOSED SESSION",
		);
		assert.equal(closed?.videoOffset, "17:07");
		// Section labels with nothing under them, page headers, rosters and
		// votes never become items.
		for (const t of [
			"PRESENTATIONS",
			"CITY DEPARTMENT BUSINESS",
			"REGULAR MEETINGLAR MEETING",
		]) {
			assert.ok(!titles.includes(t), t);
		}
		assert.ok(!titles.some((t) => /^(PRESENT|AYES|NOES|ABSENT)\b/.test(t)));
		assert.ok(!titles.some((t) => t.startsWith("CHINO HILLS CITY COUNCIL")));
		// Nothing past "Respectfully submitted" (signature, DocuSign stamp).
		assert.ok(!items.at(-1)?.body.includes("CHERYL BALZ"));
		assert.ok(!items.some((i) => /Docusign/i.test(i.body)));
	});

	it("splits the real 2026-01-13 minutes, whose text has no blank lines", () => {
		// WebLink kept no paragraph breaks in this one, so headings cannot be
		// found by the blank line above them.
		const items = extractMinutesItems(
			readFileSync(
				join(
					import.meta.dirname,
					"__fixtures__",
					"chinohills-cc-minutes-2026-01-13.txt",
				),
				"utf8",
			),
		);
		assert.equal(items.length, 33);
		const titles = items.map((i) => i.title);
		assert.equal(titles[0], "CONVENE MEETING AND ROLL CALL");
		assert.equal(titles[3], "REAL PROPERTY NEGOTIATIONS");
		assert.ok(titles.includes("MONTHLY FINANCIAL REPORT"));
		assert.ok(titles.includes("ACCESSORY DWELLING UNITS - ORDINANCE ADOPTED"));
		// Roster names and the masthead never become items.
		assert.ok(
			!titles.some((t) => /MARQUEZ|BOBADILLA|CITY OF CHINO HILLS/.test(t)),
		);
	});

	it("splits the timestamp off the title", () => {
		const [item] = extractMinutesItems(
			"\nINVOCATION [01:20]\nLed by a pastor.",
		);
		assert.equal(item.title, "INVOCATION");
		assert.equal(item.videoOffset, "01:20");
	});

	it("keeps bulleted all-caps sub-points inside their item", () => {
		const items = extractMinutesItems(
			"\nCOUNCIL REPORTS [33:13]\nCouncil Member Rogers\n\n• DESALTER AUTHORITY BOARD\nMet Tuesday.",
		);
		assert.equal(items.length, 1);
		assert.match(items[0].body, /DESALTER AUTHORITY BOARD Met Tuesday/);
	});

	it("keeps colon headings and strips other bodies' page headers", () => {
		const items = extractMinutesItems(
			"\nPUBLIC HEARING: FEE STUDY [05:00]\nHeard.\nPARKS & RECREATION COMMISSION 2026-7\nSPECIAL MEETING\nContinued.\n\nAYES: ALL\nDone.\n  Respectfully submitted,\nCLERK",
		);
		assert.equal(items.length, 1);
		assert.equal(items[0].title, "PUBLIC HEARING: FEE STUDY");
		assert.equal(items[0].body, "Heard. Continued. AYES: ALL Done.");
	});

	it("joins a heading wrapped after prose, but not a roster or a label", () => {
		const items = extractMinutesItems(
			[
				"REGULAR MEETING",
				"CONSENT CALENDAR [15:57]",
				"Approved.",
				"AGREEMENT AMENDMENT - MAINTENANCE OF CREEK AREA WITHIN",
				"MORNINGSIDE PARK",
				"The City Council authorized Amendment No. 2.",
				"PRESENTATIONS",
				"HOLIDAY HOME DECORATING CONTEST WINNERS [01:56]",
				"Mayor Johsz presented gift cards.",
			].join("\n"),
		);
		assert.deepEqual(
			items.map((i) => i.title),
			[
				"CONSENT CALENDAR",
				"AGREEMENT AMENDMENT - MAINTENANCE OF CREEK AREA WITHIN MORNINGSIDE PARK",
				"HOLIDAY HOME DECORATING CONTEST WINNERS",
			],
		);
	});

	it("joins a timestamped heading wrapped at the margin, but not the roster or a numbered item", () => {
		const items = extractMinutesItems(
			[
				"REGULAR MEETING",
				"LYNNAE SISEMORE, ASSISTANT CITY CLERK",
				"DAVE WILLIAMS, FIRE CHIEF, CHINO VALLEY FIRE DISTRICT",
				"PLEDGE OF ALLEGIANCE TO THE FLAG [02:10]",
				"Led by a scout.",
				"RECOGNITION - 29TH ANNUAL CELEBRATE THE FAMILY POSTER/ESSAY",
				"WRITING CONTEST WINNERS [16:46]",
				"Mayor Johsz introduced the winners.",
				"DISCUSSION CALENDAR",
				"WATER CONSERVATION, PROHIBITING USE OF POTABLE WATER FOR",
				"IRRIGATION OF NONFUNCTIONAL TURF - ORDINANCE INTRODUCED [39:29]",
				"Staff presented.",
				"CONSENT CALENDAR",
				"2. MINUTES OF MAY 5, 2026, REGULAR MEETING —APPROVED",
				"3. DESIGN REVIEW DR-0009-2025 —APPROVED [05:00]",
				"Approved.",
			].join("\n"),
		);
		assert.deepEqual(
			items.map((i) => i.title),
			[
				"PLEDGE OF ALLEGIANCE TO THE FLAG",
				"RECOGNITION - 29TH ANNUAL CELEBRATE THE FAMILY POSTER/ESSAY WRITING CONTEST WINNERS",
				"WATER CONSERVATION, PROHIBITING USE OF POTABLE WATER FOR IRRIGATION OF NONFUNCTIONAL TURF - ORDINANCE INTRODUCED",
				"3. DESIGN REVIEW DR-0009-2025 —APPROVED",
			],
		);
	});

	it("keeps capital-O bullets and their wraps inside the item", () => {
		const items = extractMinutesItems(
			[
				"REGULAR MEETING",
				"COUNCIL REPORTS [01:25:05]",
				"Council Member Rogers",
				"O COMMUNITY, ECONOMIC, AND HUMAN DEVELOPMENT",
				"COMMITTEE",
				"Met on Thursday.",
			].join("\n"),
		);
		assert.deepEqual(
			items.map((i) => i.title),
			["COUNCIL REPORTS"],
		);
	});

	it("never takes a page-header date into a heading", () => {
		const items = extractMinutesItems(
			[
				"REGULAR MEETING",
				"CITY BUDGET",
				"Discussed.",
				"ING JUNE 9, 2026",
				"ADJOURNMENT",
				"The meeting was adjourned at 7:38 p.m.",
			].join("\n"),
		);
		assert.equal(items.at(-1)?.title, "ADJOURNMENT");
	});

	it("returns nothing for text with no headings", () => {
		assert.deepEqual(extractMinutesItems("No headings here at all."), []);
	});
});

describe("chinohills-minutes run", () => {
	it("ingests a well-formed drop and links items to the folder url", async () => {
		const dir = dropWith({
			"chinohills-city-council-2026-08-11-minutes.pdf":
				makePdf(COUNCIL_MINUTES),
		});
		const { fake, threw } = await runOn(dir);
		assert.equal(threw, null, `unexpected throw: ${threw?.message}`);

		assert.equal(fake.ingested.length, 1);
		const doc = fake.ingested[0].meta;
		assert.equal(doc.docType, "minutes");
		assert.equal(doc.meetingDate, "2026-08-11");
		// Exact, not a substring match: the reader-facing link is the whole
		// point of the record, and a partial match would pass on a wrong folder.
		assert.equal(
			doc.url,
			"https://publicportal.chinohills.org/WebLink/Browse.aspx?startid=66925",
		);
		assert.match(doc.title as string, /City Council/);
		// The archived bytes are the PDF itself, not extracted text.
		assert.equal(fake.ingested[0].bytes.subarray(0, 5).toString(), "%PDF-");

		assert.equal(fake.items.length, 3);
		assert.equal(fake.items[0].item_type, "agenda_item");
		assert.equal(fake.items[1].title, "CONSENT CALENDAR");
		assert.equal(
			(fake.items[1].meta as { videoOffset: string }).videoOffset,
			"01:00",
		);
		assert.equal(fake.items[0].external_id, "city-council-2026-08-11-1");
		assert.equal(fake.items[0].occurred_at, "2026-08-11");
		assert.equal(
			fake.items[0].source_url,
			"https://publicportal.chinohills.org/WebLink/Browse.aspx?startid=66925",
		);
	});

	it("never requests anything over the network", async () => {
		// The whole reason this scraper exists. A future edit that adds a fetch
		// to the Laserfiche host should fail here.
		const dir = dropWith({
			"chinohills-city-council-2026-08-11-minutes.pdf":
				makePdf(COUNCIL_MINUTES),
		});
		const { fake } = await runOn(dir);
		assert.deepEqual(fake.requested, []);
		assert.deepEqual(fake.documents, []);
	});

	it("fails the run when a file is rejected, rather than reporting success", async () => {
		// The chinohills-swagit lesson: noting a problem and returning normally
		// records status 'success' with 0 items and hides an outage indefinitely.
		const dir = dropWith({
			"chinohills-city-council-2026-08-11-minutes.pdf":
				makePdf(COUNCIL_MINUTES),
			"not-a-known-name.pdf": makePdf(["whatever"]),
		});
		const { fake, threw } = await runOn(dir);
		assert.ok(threw, "a rejected file must fail the run");
		assert.match(threw.message, /1 file\(s\) rejected/);
		// The good file is still ingested; one bad name does not block the rest.
		assert.equal(fake.ingested.length, 1);
	});

	it("rejects an HTML error page saved with a .pdf name", async () => {
		const dir = dropWith({
			"chinohills-city-council-2026-08-11-minutes.pdf":
				"<html><body>Session expired</body></html>",
		});
		const { fake, threw } = await runOn(dir);
		assert.ok(threw);
		assert.match(threw.message, /not a PDF/);
		assert.equal(fake.ingested.length, 0);
	});

	it("refuses a file whose text contradicts its filename date", async () => {
		const dir = dropWith({
			// Text says August 11; the name claims September 8.
			"chinohills-city-council-2026-09-08-minutes.pdf":
				makePdf(COUNCIL_MINUTES),
		});
		const { fake, threw } = await runOn(dir);
		assert.ok(threw);
		assert.match(
			threw.message,
			/refusing to file minutes under the wrong meeting/,
		);
		assert.equal(fake.ingested.length, 0);
	});

	it("treats an empty drop directory as healthy, not as a failure", async () => {
		const { fake, threw } = await runOn(dropWith({}));
		assert.equal(threw, null);
		assert.equal(fake.ingested.length, 0);
		assert.ok(fake.notes.some((n) => /is empty/.test(n)));
	});

	it("treats a missing drop directory as healthy and says where it looked", async () => {
		const dir = join(tmpdir(), "cvt-minutes-does-not-exist-12345");
		rmSync(dir, { recursive: true, force: true });
		const { fake, threw } = await runOn(dir);
		assert.equal(threw, null);
		assert.ok(fake.notes.some((n) => n.includes(dir)));
	});

	it("skips a file whose content hash is already held, without parsing it", async () => {
		const dir = dropWith({
			"chinohills-city-council-2026-08-11-minutes.pdf":
				makePdf(COUNCIL_MINUTES),
		});
		const fake = fakeScraperContext({});
		// Stand in for a database that already holds this document.
		(fake.ctx as { db: unknown }).db = {
			raw: { prepare: () => ({ get: () => ({ id: 7 }) }) },
		} as unknown as typeof fake.ctx.db;
		const prev = process.env.CVT_MINUTES_DROP_DIR;
		process.env.CVT_MINUTES_DROP_DIR = dir;
		try {
			await scraper.run(fake.ctx);
		} finally {
			if (prev === undefined) delete process.env.CVT_MINUTES_DROP_DIR;
			else process.env.CVT_MINUTES_DROP_DIR = prev;
		}
		assert.equal(fake.ingested.length, 0);
		assert.equal(fake.items.length, 0);
		assert.ok(fake.notes.some((n) => /1 already held/.test(n)));
	});

	it("archives a minutes PDF that has no numbered items, and says so", async () => {
		const dir = dropWith({
			"chinohills-tres-hermanos-jpa-2026-08-11-minutes.pdf": makePdf([
				"TRES HERMANOS JPA",
				"August 11, 2026",
				"REGULAR MEETING",
				"No business was conducted.",
			]),
		});
		const { fake, threw } = await runOn(dir);
		assert.equal(threw, null);
		assert.equal(fake.ingested.length, 1);
		assert.equal(fake.items.length, 0);
		assert.ok(fake.notes.some((n) => /no items were parsed/.test(n)));
	});

	it("ingests WebLink plain text saved as .txt, archiving the text itself", async () => {
		const dir = dropWith({
			"chinohills-city-council-2026-08-11-minutes.txt": REAL_MINUTES,
		});
		const { fake, threw } = await runOn(dir);
		assert.equal(threw, null, `unexpected throw: ${threw?.message}`);
		assert.equal(fake.ingested.length, 1);
		assert.equal(fake.ingested[0].meta.ext, "txt");
		assert.equal(fake.ingested[0].bytes.toString("utf8"), REAL_MINUTES);
		assert.equal(fake.items.length, 31);
		assert.ok(fake.notes.some((n) => /1 newly archived/.test(n)));
	});

	it("rejects an HTML error page saved with a .txt name", async () => {
		const dir = dropWith({
			"chinohills-city-council-2026-08-11-minutes.txt":
				"<!DOCTYPE html><html><body>Session expired</body></html>",
		});
		const { fake, threw } = await runOn(dir);
		assert.ok(threw);
		assert.match(threw.message, /looks like HTML/);
		assert.equal(fake.ingested.length, 0);
	});
});
