import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	BUILTIN_ALLOWLIST,
	type GateFailure,
	type GateInput,
	validateDraft,
} from "./validators.ts";

function failuresFor(
	f: GateFailure[],
	gate: GateFailure["gate"],
): GateFailure[] {
	return f.filter((x) => x.gate === gate);
}

const FOOTER =
	"\n\n---\n\n*Generated from public records with automated review; see sources linked above. Corrections: see About page.*\n";

// ---------------------------------------------------------------------------
// Happy path — realistic, drawn from actual Chino Legistar item shapes
// (see data/cvtoday.db items table: agenda_item/vote rows for event 1963).
// ---------------------------------------------------------------------------

const MEETING_URL =
	"https://chino.legistar.com/MeetingDetail.aspx?ID=1963&GUID=FCED2B78-20F3-40ED-B45D-72741543B315";
const ITEM_URL =
	"https://chino.legistar.com/LegislationDetail.aspx?ID=8140814&GUID=18EB2940-969B-4C96-878D-AF735AAD45B2";

const HAPPY_CORPUS = `
CALL TO ORDER
The July 21, 2026, Regular Meeting of the Chino City Council / Successor Agency to the
Redevelopment Agency was called to order at 4:30 pm by Mayor Eunice M. Ulloa in the
Council Chambers.

Establish a Capital project and Award a Professional Services agreement to Van Dyke
Landscape Architects for Irrigation & Landscape Design Services for Ayala Park. Staff
report: the agreement amount is $48,500 for design services at Ayala Park.

Eunice M. Ulloa: AYES
Curtis Burton: AYES
Karen C. Comstock: AYES
Marisela Rendon: AYES
Tom Haughey: AYES
AYES: 5 NOES: 0 - Motion carried.
{"eventItemId":54464,"eventItemTitle":"Establish a Capital project and Award a
Professional Services agreement to Van Dyke Landscape Architects for Irrigation &
Landscape Design Services for Ayala Park.","person":"Eunice M. Ulloa","personId":264,
"vote":"AYES"}
`;

const HAPPY_BODY = `## Chino City Council — July 21, 2026 Recap

The Chino City Council opened its regular meeting at 4:30 p.m. on July 21, 2026, with
Mayor Eunice M. Ulloa presiding. [Meeting agenda](${MEETING_URL})

The council voted 5-0 to award a $48,500 professional services agreement to Van Dyke
Landscape Architects for irrigation and landscape design at Ayala Park. [Item detail](${ITEM_URL})

- [Full agenda packet](${MEETING_URL})
${FOOTER}`;

describe("validateDraft — happy path", () => {
	test("a properly cited draft built from a small real-shaped corpus passes all gates", () => {
		const input: GateInput = {
			bodyMd: HAPPY_BODY,
			allowedUrls: [MEETING_URL, ITEM_URL],
			inputCorpus: HAPPY_CORPUS,
		};
		const report = validateDraft(input);
		assert.equal(report.pass, true, JSON.stringify(report.failures, null, 2));
		assert.equal(report.failures.length, 0);
		assert.ok(report.stats.substantiveBlocks >= 2);
	});
});

describe("validateDraft — podcast connectives", () => {
	test("sentence-initial handoffs the podcast prompt asks for are not names", () => {
		const url = "https://example.com/a";
		for (const lead of [
			"Turning to",
			"Staying with",
			"Right, and on",
			"Thanks. On",
			"Moving to",
		]) {
			const report = validateDraft({
				bodyMd: `${lead} the council, a vote was held. [source](${url})`,
				allowedUrls: [url],
				inputCorpus: "a vote was held at the council",
			});
			assert.deepEqual(failuresFor(report.failures, "proper_names"), [], lead);
		}
	});
});

// ---------------------------------------------------------------------------
// Gate 1a — citations
// ---------------------------------------------------------------------------

describe("Gate 1a — citations", () => {
	test("fails: substantive paragraph with no link", () => {
		const input: GateInput = {
			bodyMd: `The council approved the new budget after a lengthy discussion.`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"The council approved the new budget after a lengthy discussion.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(failuresFor(report.failures, "citations").length > 0);
	});

	test("fails: link URL not in allowedUrls (exact-match, no prefix match)", () => {
		const input: GateInput = {
			bodyMd: `The council approved the budget. [Agenda](https://chino.legistar.com/MeetingDetail.aspx?ID=1)`,
			allowedUrls: [
				"https://chino.legistar.com/MeetingDetail.aspx?ID=1&GUID=X",
			], // similar but not identical
			inputCorpus: "The council approved the budget.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		const cite = failuresFor(report.failures, "citations");
		assert.ok(
			cite.some((f) => f.detail.includes("not in the allowed source list")),
		);
	});

	test("trailing-slash normalization: URL matches allowedUrls regardless of a single trailing slash", () => {
		const input: GateInput = {
			bodyMd: `The council met. [Agenda](https://example.com/agenda/)`,
			allowedUrls: ["https://example.com/agenda"], // no trailing slash
			inputCorpus: "The council met.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "citations").length, 0);
	});

	test("list item stating a fact needs its own link (fails without one)", () => {
		const input: GateInput = {
			bodyMd: `Agenda highlights:\n\n- The council approved a $10,000 grant to the library.\n- [Full agenda](https://example.com/agenda)`,
			allowedUrls: ["https://example.com/agenda"],
			inputCorpus: "The council approved a $10,000 grant to the library.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(failuresFor(report.failures, "citations").length > 0);
	});

	test("pure-link list items are exempt (a bullet that is only a link needs no separate scrutiny)", () => {
		const input: GateInput = {
			bodyMd: `The council discussed the agenda. [Recap](https://example.com/a)\n\n- [Agenda](https://example.com/agenda)\n- [Minutes](https://example.com/minutes)`,
			allowedUrls: [
				"https://example.com/a",
				"https://example.com/agenda",
				"https://example.com/minutes",
			],
			inputCorpus: "The council discussed the agenda.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "citations").length, 0);
	});

	test("headings and horizontal rules are exempt from the citation requirement", () => {
		const input: GateInput = {
			bodyMd: `## Chino City Council Recap\n\n---\n\nThe council approved the item. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The council approved the item.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "citations").length, 0);
	});

	test("disclosure footer content after the final --- is exempt, including from URL and name scanning", () => {
		const input: GateInput = {
			bodyMd: `The council approved the item. [Agenda](https://example.com/a)${FOOTER}`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The council approved the item.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, true, JSON.stringify(report.failures, null, 2));
	});

	test("a mid-document --- that is NOT the disclosure footer does not exempt what follows it (fail-closed)", () => {
		const input: GateInput = {
			bodyMd: `The council approved the item. [Agenda](https://example.com/a)\n\n---\n\nThe council also approved a second, uncited item.`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"The council approved the item. The council also approved a second item.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(failuresFor(report.failures, "citations").length > 0);
	});

	test("fails: empty draft", () => {
		const report = validateDraft({
			bodyMd: "",
			allowedUrls: [],
			inputCorpus: "",
		});
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "citations").some((f) =>
				f.detail.includes("no substantive content"),
			),
		);
	});

	test("fails: draft that is only headings", () => {
		const input: GateInput = {
			bodyMd: `# Chino City Council Recap\n\n## July 21, 2026`,
			allowedUrls: [],
			inputCorpus: "July 21, 2026",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "citations").some((f) =>
				f.detail.includes("no substantive content"),
			),
		);
	});
});

// ---------------------------------------------------------------------------
// Gate 1b — numeric consistency
// ---------------------------------------------------------------------------

describe("Gate 1b — numeric consistency", () => {
	test("fails: invented dollar amount not in corpus", () => {
		const input: GateInput = {
			bodyMd: `The council awarded a $99,000 contract for street repairs. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The council awarded a $48,500 contract for street repairs.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		const numeric = failuresFor(report.failures, "numeric");
		assert.ok(
			numeric.some(
				(f) => f.detail.includes("99,000") || f.detail.includes("99000"),
			),
		);
	});

	test("fails: vote tally not corroborated by corpus", () => {
		const input: GateInput = {
			bodyMd: `The council voted 4-1 to approve the item. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"The council discussed the item at length. Staff recommended approval. Mayor Ulloa called for public comment.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "numeric").some((f) =>
				f.detail.includes("vote tally"),
			),
		);
	});

	test('passes: vote tally corroborated via literal "N-M" substring in corpus even if phrased differently elsewhere', () => {
		const input: GateInput = {
			bodyMd: `The council voted 4-1 to approve the item. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Motion result: 4-1. Motion carried.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "numeric").length, 0);
	});

	test("passes: reworded date — draft long-form matches corpus ISO form", () => {
		const input: GateInput = {
			bodyMd: `The council will meet on August 12, 2026. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "meeting_date: 2026-08-12",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "numeric").length, 0);
	});

	test("passes: reworded date — draft ISO matches corpus US-slash form", () => {
		const input: GateInput = {
			bodyMd: `The meeting occurred on 2026-08-12. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Posted 8/12/2026 by the City Clerk.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "numeric").length, 0);
	});

	test("fails: a date not present in the corpus in any form", () => {
		const input: GateInput = {
			bodyMd: `The council will meet on August 19, 2026. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "meeting_date: 2026-08-12",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "numeric").some((f) =>
				f.detail.includes("date"),
			),
		);
	});

	test("passes: digit-grouping variant ($1,234,567 in draft vs 1234567 in corpus)", () => {
		const input: GateInput = {
			bodyMd: `The project budget is $1,234,567 for this fiscal year. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "total_budget: 1234567",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "numeric").length, 0);
	});

	test('passes: percentage spelled out in corpus ("42 percent") matches "42%" in draft', () => {
		const input: GateInput = {
			bodyMd: `Water usage dropped 42% compared to last year. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Usage decreased by 42 percent compared to last year.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "numeric").length, 0);
	});

	test('passes: time format equivalence ("6:00 p.m." draft vs "6:00 PM" corpus)', () => {
		const input: GateInput = {
			bodyMd: `The meeting begins at 6:00 p.m. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Meeting time: 6:00 PM in the Council Chambers.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "numeric").length, 0);
	});

	test("fails: small counting number derived from list structure, not literally in corpus (default strict)", () => {
		const input: GateInput = {
			bodyMd: `The council reviewed 3 agenda items during the closed session. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Item 1: real property negotiations. Item 2: pending litigation. Item 3: personnel matter.",
		};
		const report = validateDraft(input);
		// "1" and "2" are in the corpus as item labels but "3" also happens to be present here
		// (Item 3) — construct a variant with a genuinely absent count to keep the assertion honest.
		const input2: GateInput = {
			bodyMd: `The council reviewed 5 agenda items during the closed session. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Item 1: real property negotiations. Item 2: pending litigation. Item 3: personnel matter.",
		};
		const report2 = validateDraft(input2);
		assert.equal(report2.pass, false);
		assert.ok(failuresFor(report2.failures, "numeric").length > 0);
		void report; // input/report retained for readability of the "3 happens to be present" note above
	});
});

// ---------------------------------------------------------------------------
// Gate 1c — proper-name whitelist
// ---------------------------------------------------------------------------

describe("Gate 1c — proper-name whitelist", () => {
	test("fails: invented person name not in corpus", () => {
		const input: GateInput = {
			bodyMd: `Councilmember Jonathan Reyes moved to approve the item. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Eunice M. Ulloa moved to approve the item. The motion carried.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Jonathan Reyes"),
			),
		);
	});

	test("fails: garbled name variant (transcript-typo name) even though a similar real name exists in corpus", () => {
		const input: GateInput = {
			bodyMd: `Councilmember Marria Lopez seconded the motion. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maria Lopez seconded the motion during the regular meeting.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Marria Lopez"),
			),
		);
	});

	test("passes: titled real name grounded even when the corpus never repeats the title", () => {
		const input: GateInput = {
			bodyMd: `Mayor Eunice M. Ulloa called the meeting to order. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Eunice M. Ulloa called the meeting to order at 4:30 pm.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("fails: multi-token name must match as a whole sequence, not as separately-grounded words", () => {
		const input: GateInput = {
			bodyMd: `Maria Lopez spoke during public comment. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maria attended the budget workshop last spring. The Lopez family runs a bakery on Central Avenue.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Maria Lopez"),
			),
		);
	});

	test("does not false-positive: prose word does not fuse with an adjacent link label into one name", () => {
		// Regression: first live recap was held on phantom name "LLMDs LLMD" —
		// link-stripping erased the "[" between prose and label, so the
		// whitespace-gap anti-fusion rule never saw a boundary.
		const input: GateInput = {
			bodyMd: `The council confirmed the annual assessments for six LLMDs [LLMD item](https://example.com/a).`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Adopt Landscape and Lighting Maintenance District (LLMD) Assessment. The six LLMDs cover parkway landscaping citywide.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("does not false-positive: chained citation links do not fuse with prose or each other", () => {
		// First link is followed by another link (citation position), second by
		// end punctuation — neither label may fuse with the prose before them.
		// The two capitalized runs must NOT be adjacent in the corpus (period-
		// collapsing in corpus normalization would otherwise mask a fusion).
		const input: GateInput = {
			bodyMd: `The assessments were confirmed for six LLMDs [LLMD item](https://example.com/a) [Vote](https://example.com/a).`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Adopt Landscape and Lighting Maintenance District (LLMD) Assessment was heard. The six LLMDs cover parkway landscaping citywide.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("fails: hallucinated composite name split across a mid-sentence link boundary (Codex review finding)", () => {
		// "Maria [Lopez](url) spoke" renders to the reader as the name "Maria
		// Lopez". A mid-sentence link label is content, not citation chrome —
		// it must be scanned as one sequence with the adjacent prose, and the
		// composite must fail when only its halves are separately grounded.
		const input: GateInput = {
			bodyMd: `Maria [Lopez](https://example.com/a) spoke during public comment. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maria attended the workshop. Councilmember Lopez was absent.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Maria Lopez"),
			),
		);
	});

	test("fails: composite-name bypass via comma after the link (Codex follow-up finding)", () => {
		// Non-sentence-ending punctuation after a link is a clause continuation,
		// not citation position — the label must still splice and scan strictly.
		const input: GateInput = {
			bodyMd: `Maria [Lopez](https://example.com/a), a resident, spoke during public comment. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maria attended the workshop. Councilmember Lopez was absent.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Maria Lopez"),
			),
		);
	});

	test("fails: composite-name bypass via a decoy second link before a comma (Codex follow-up finding)", () => {
		// A chain of links is citation position only if the chain TERMINATES
		// like one; a comma continuation after the chain means the labels are
		// clause content and must splice and scan strictly.
		const input: GateInput = {
			bodyMd: `Maria [Lopez](https://example.com/a) [Source](https://example.com/a), spoke during public comment. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maria attended the workshop. Councilmember Lopez was absent. Source materials were provided.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Maria Lopez"),
			),
		);
	});

	test("fails: garbled name inside a link label is still scanned and caught", () => {
		const input: GateInput = {
			bodyMd: `The board heard the report. [Elise Jukley presentation](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"The board heard the report from Elise Buckley during the meeting.",
		};
		const report = validateDraft(input);
		assert.equal(report.pass, false);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Elise Jukley"),
			),
		);
	});

	test("does not false-positive: sentence-initial common word is not treated as a name", () => {
		const input: GateInput = {
			bodyMd: `The council approved the item unanimously. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The council approved the item unanimously.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	// A podcast turn makes every sentence sentence-initial, so the function word
	// opening it must never read as a name. The corpus deliberately does not
	// contain the opener: that is the case that held the 2026-W38 episode.
	for (const opener of ["Another", "Both", "Several", "One", "There", "More"]) {
		test(`does not false-positive: "${opener}" opening a turn is not a name`, () => {
			const input: GateInput = {
				bodyMd: `**Maya:** ${opener} extreme heat warnings were issued on September 9. [Source](https://example.com/a)`,
				allowedUrls: ["https://example.com/a"],
				inputCorpus: "Maya. An extreme heat warning was issued on September 9.",
			};
			const report = validateDraft(input);
			assert.equal(failuresFor(report.failures, "proper_names").length, 0);
		});
	}

	test('does not false-positive: sentence-initial institutional noun ("Staff recommended...")', () => {
		const input: GateInput = {
			bodyMd: `Staff recommended approval of the contract. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "City staff recommended approval of the contract.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("does not false-positive: built-in allowlist entries need no corpus grounding", () => {
		const input: GateInput = {
			bodyMd: `Chino Hills City Council will meet in California this Tuesday in August. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "A regular meeting is scheduled for this week.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("built-in allowlist is non-empty and contains the documented anchors", () => {
		assert.ok(BUILTIN_ALLOWLIST.includes("chino"));
		assert.ok(BUILTIN_ALLOWLIST.includes("chino hills"));
		assert.ok(BUILTIN_ALLOWLIST.includes("city council"));
		assert.ok(BUILTIN_ALLOWLIST.includes("monday"));
		assert.ok(BUILTIN_ALLOWLIST.includes("august"));
		assert.ok(BUILTIN_ALLOWLIST.includes("california"));
	});

	test("does not false-positive: a speaker label does not eat the sentence-initial slot", () => {
		const input: GateInput = {
			bodyMd:
				`**Dan:** On Monday September 14th, the Chino Branch Library holds Preschool Storytime. [Source](https://example.com/a)\n\n` +
				`**Maya:** A Community Science Bioblitz takes place Saturday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya Dan. " +
				"Monday September 14th the Chino Branch Library holds Preschool Storytime. " +
				"Community Science Bioblitz takes place Saturday.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("a time's colon is not a sentence boundary", () => {
		const input: GateInput = {
			bodyMd: `The meeting starts at 7:30 Pacific Standard Time. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The meeting starts at 7:30 p.m.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Pacific Standard Time"),
			),
		);
	});

	test("does not false-positive: undotted AM/PM grounds against a dotted corpus", () => {
		const input: GateInput = {
			bodyMd: `**Dan:** The advisory ran from 10 AM Tuesday until 8 PM Thursday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Dan. The advisory ran from 10 a.m. Tuesday until 8 p.m. Thursday.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("does not false-positive: a meridiem grounds anywhere in the candidate, not just first", () => {
		const input: GateInput = {
			bodyMd: `**Dan:** Registration opens Monday AM and the gate shuts Thursday PM. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Dan. Registration opens Monday a.m. and the gate shuts Thursday p.m.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("does not false-positive: a bare trailing meridiem grounds against a dotted corpus", () => {
		const input: GateInput = {
			bodyMd: `**Dan:** The meeting ends at 8 PM. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Dan. The meeting ends at 8 p.m.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("does not false-positive: any dotted abbreviation grounds undotted (U.S. -> US)", () => {
		const input: GateInput = {
			bodyMd: `**Dan:** The US Forest Service closed the trail. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Dan. The U.S. Forest Service closed the trail.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("closing up dotted initials does not swallow a middle initial's surname", () => {
		const input: GateInput = {
			bodyMd: `**Dan:** Mayor Eunice M Ulloa spoke, and so did Curtis Burton. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Dan. Mayor Eunice M. Ulloa spoke, and so did C. Burton.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Curtis Burton"),
			),
		);
		assert.equal(
			failuresFor(report.failures, "proper_names").filter((f) =>
				f.detail.includes("Ulloa"),
			).length,
			0,
		);
	});

	test("consecutive initials ground both spaced and closed up", () => {
		for (const spelling of ["J R R Tolkien", "J.R.R. Tolkien"]) {
			const input: GateInput = {
				bodyMd: `**Dan:** The library discussed ${spelling}. [Source](https://example.com/a)`,
				allowedUrls: ["https://example.com/a"],
				inputCorpus: "Dan. The library discussed J. R. R. Tolkien.",
			};
			const report = validateDraft(input);
			assert.equal(
				failuresFor(report.failures, "proper_names").length,
				0,
				spelling,
			);
		}
	});

	test("a meridiem does not hide an ungrounded name next to it", () => {
		const input: GateInput = {
			bodyMd: `**Dan:** Doors open at 8 PM Rialto Bandshell. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Dan. Doors open at 8 p.m.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Rialto Bandshell"),
			),
		);
	});

	test("does not false-positive: a draft dropping the timezone still grounds", () => {
		const input: GateInput = {
			bodyMd: `**Dan:** The advisory ran from 10 AM Wednesday until 8 PM Thursday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Dan. WHEN...From 10 AM Wednesday to 8 PM PDT Thursday. IMPACTS...Hot temperatures.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("a clock marker breaks a sequence from any position, not just the front", () => {
		// Markers turn up before, after and between the weekdays they sit next
		// to. Breaking on them (rather than stripping the leading one) is what
		// makes every one of these reduce to a bare allowlisted weekday.
		for (const phrasing of [
			"The advisory expires 8 PM Thursday PDT.", // trailing zone
			"The advisory expires Thursday PM.", // trailing marker
			"The advisory runs Wednesday PDT Thursday.", // marker in the middle
			"PDT Thursday is when the advisory expires.", // sentence-initial marker
		]) {
			const input: GateInput = {
				bodyMd: `**Dan:** ${phrasing} [Source](https://example.com/a)`,
				allowedUrls: ["https://example.com/a"],
				inputCorpus:
					"Dan. WHEN...From 10 AM Wednesday to 8 PM PDT Thursday. IMPACTS...Hot temperatures.",
			};
			const report = validateDraft(input);
			assert.equal(
				failuresFor(report.failures, "proper_names").length,
				0,
				phrasing,
			);
		}
	});

	test("a clock marker splits its neighbours instead of hiding them", () => {
		// The breaker must not become a way to launder a hallucination by
		// parking it next to a marker: each side is still checked on its own.
		const input: GateInput = {
			bodyMd: `**Dan:** Gates open Thursday PDT Rialto Bandshell. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Dan. Gates open 8 PM PDT Thursday.",
		};
		const report = validateDraft(input);
		const failures = failuresFor(report.failures, "proper_names");
		assert.ok(failures.some((f) => f.detail.includes("Rialto Bandshell")));
		assert.equal(
			failures.filter((f) => f.detail.includes("PDT")).length,
			0,
			"the marker itself must never appear in a reported candidate",
		);
	});

	test("a qualified name passes when the corpus carries that exact name", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** The Chino Hills Parks and Recreation Commission meets Wednesday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Meeting Preview: Chino Hills Parks and Recreation Commission — September 16, 2026.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("a place spliced onto a grounded name is held (the corpus must carry the whole name)", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** The Chino Hills Parks and Recreation Commission meets Wednesday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Meeting Preview: Parks and Recreation Commission — September 16, 2026.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Chino Hills Parks"),
			),
		);
	});

	test("a place prefix does not swap a name's jurisdiction", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** The Chino Hills High School hosts the workshop. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. The Chino High School hosts the workshop.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Chino Hills High School"),
			),
		);
	});

	test("a place prefix does not turn a common noun into a venue name", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** The Chino Hills Park opens Wednesday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. The park opens Wednesday.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Chino Hills Park"),
			),
		);
	});

	test("a place does not launder an invented name behind it", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** The Chino Hills Fabricated Hall opens Wednesday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Meeting Preview: Parks and Recreation Commission — September 16, 2026.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Fabricated Hall"),
			),
		);
	});

	test("a name that only matches the corpus mid-word is held", () => {
		// "Chino Hills Park" shares the prefix "Chino Hills" and the stem "Park"
		// with the corpus, but the corpus names no such venue.
		const input: GateInput = {
			bodyMd: `**Maya:** The Chino Hills Park opens Wednesday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Meeting Preview: Parks and Recreation Commission — September 16, 2026.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Chino Hills Park"),
			),
		);
	});

	test("a weekday or state is not a place prefix that can launder a name", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** The Nevada Recreation Commission meets Wednesday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Meeting Preview: Parks and Recreation Commission — September 16, 2026.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Nevada Recreation Commission"),
			),
		);
	});

	test("does not false-positive: a run of allowlisted words fused by a dropped comma", () => {
		// Sources write "Monday, August 24"; the draft drops the comma. Both
		// words are allowlisted on their own, and the pair names nothing.
		const input: GateInput = {
			bodyMd: `**Maya:** Monday August 24th, Preschool Storytime takes place. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Preschool Storytime is on Monday, August 24 at the library.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("a run of allowlisted words that are not dates is still grounded", () => {
		// "Georgia" and "Washington" are both allowlisted states, but strung
		// together they name a person the corpus never mentions.
		const input: GateInput = {
			bodyMd: `**Maya:** Mayor Georgia Washington spoke at the meeting. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. Mayor Jane Smith spoke at the meeting.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Georgia Washington"),
			),
		);
	});

	test("an allowlisted run does not excuse a name with unlisted words in it", () => {
		// The guard that keeps the jurisdiction swap catchable: "High" and
		// "School" are not allowlisted, so the whole candidate is still judged.
		const input: GateInput = {
			bodyMd: `**Maya:** Chino Hills High School won on Friday. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. Chino High School won on Friday.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Chino Hills High School"),
			),
		);
	});

	test("two month words in a row are a person, not a date, and must ground", () => {
		// Month names double as first names, so "April May" is a full name the
		// date exemption must not wave through.
		const input: GateInput = {
			bodyMd: `**Maya:** Mayor April May spoke at the meeting. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. Mayor Jane Smith spoke at the meeting.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("April May"),
			),
		);
	});

	test("does not false-positive: a street suffix spoken in full against an abbreviated record", () => {
		// The ABC feed writes "4125 Riverside Dr"; an episode read aloud says
		// "Riverside Drive", which is the right choice for audio.
		const input: GateInput = {
			bodyMd: `**Maya:** Gozo Kitchen and Lounge at 4125 Riverside Drive held a Type 41 license. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Gozo Kitchen and Lounge — type 41 — 4125 Riverside Dr, Chino, CA 91710.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("a street suffix does not excuse an invented street name", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** Gozo Kitchen and Lounge at 4125 Fabricated Drive held a license. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. Gozo Kitchen and Lounge — 4125 Riverside Dr, Chino.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Fabricated Drive"),
			),
		);
	});

	test("does not false-positive: a street suffix abbreviated in the draft against a spelled-out record", () => {
		// The other direction of the same canonicalization: both sides are
		// folded to the abbreviation, so neither spelling is privileged.
		const input: GateInput = {
			bodyMd: `**Maya:** Gozo Kitchen and Lounge at 4125 Riverside Dr held a Type 41 license. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"Maya. Gozo Kitchen and Lounge — type 41 — 4125 Riverside Drive, Chino, CA 91710.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});

	test("an abbreviated suffix does not match the start of a longer word", () => {
		// "Oak Street" canonicalizes to "oak st", which is a substring of
		// "oak station" — only a token boundary keeps the invented street out.
		const input: GateInput = {
			bodyMd: `**Maya:** The ribbon cutting is at Oak Street. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. The ribbon cutting is at Oak Station, Chino.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Oak Street"),
			),
		);
	});

	test("a spelled-out suffix does not match a longer word sharing its abbreviation", () => {
		const input: GateInput = {
			bodyMd: `**Maya:** The hearing covered Maple Avenue. [Source](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "Maya. The hearing covered Maple Avery, Chino.",
		};
		const report = validateDraft(input);
		assert.ok(
			failuresFor(report.failures, "proper_names").some((f) =>
				f.detail.includes("Maple Avenue"),
			),
		);
	});

	test("headings are excluded from name scanning (title-case headings do not need corpus grounding)", () => {
		const input: GateInput = {
			bodyMd: `## Business License Reform Approved\n\nThe council approved the item. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The council approved the item.",
		};
		const report = validateDraft(input);
		assert.equal(failuresFor(report.failures, "proper_names").length, 0);
	});
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe("edge cases", () => {
	test("corpus containing markdown itself does not confuse the gates and is not treated as an allowed URL", () => {
		const input: GateInput = {
			bodyMd: `The council approved the item. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus:
				"See the [prior release](https://example.com/nr-old) for background. The council approved the item.",
		};
		const report = validateDraft(input);
		// the draft's own citation is fine...
		assert.equal(report.pass, true, JSON.stringify(report.failures, null, 2));

		// ...but a draft that cites the URL merely because it appears as TEXT in the
		// corpus (not in allowedUrls) must still fail — inputCorpus is not a source
		// of citable URLs.
		const input2: GateInput = {
			...input,
			bodyMd: `The council approved the item. [Prior release](https://example.com/nr-old)`,
		};
		const report2 = validateDraft(input2);
		assert.equal(report2.pass, false);
		assert.ok(failuresFor(report2.failures, "citations").length > 0);
	});

	test("does not throw on malformed/unterminated markdown links", () => {
		const input: GateInput = {
			bodyMd: `The council approved the item. [Agenda](https://example.com/a\n\nAnother paragraph with [broken link text.`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The council approved the item.",
		};
		assert.doesNotThrow(() => validateDraft(input));
	});

	test("whitespace-only draft fails the same as an empty draft", () => {
		const report = validateDraft({
			bodyMd: "   \n\n  \n",
			allowedUrls: [],
			inputCorpus: "",
		});
		assert.equal(report.pass, false);
	});

	test("report shape: stats is populated and failures carry only documented gate names", () => {
		const report = validateDraft({
			bodyMd: `The council approved the item. [Agenda](https://example.com/a)`,
			allowedUrls: ["https://example.com/a"],
			inputCorpus: "The council approved the item.",
		});
		assert.equal(typeof report.pass, "boolean");
		assert.ok(typeof report.stats === "object");
		for (const f of report.failures) {
			assert.ok(["citations", "numeric", "proper_names"].includes(f.gate));
		}
	});
});

// ---------------------------------------------------------------------------
// Gate 1d — markup
// ---------------------------------------------------------------------------

describe("Gate 1d — markup", () => {
	test("fails: an HTML tag in the body, even in an otherwise clean draft", () => {
		const report = validateDraft({
			bodyMd: HAPPY_BODY.replace(
				"Ayala Park",
				'Ayala Park <a href="https://phish.example">see details</a>',
			),
			allowedUrls: [MEETING_URL, ITEM_URL],
			inputCorpus: HAPPY_CORPUS,
		});
		assert.equal(report.pass, false);
		assert.equal(failuresFor(report.failures, "markup").length, 1);
	});

	test("a bare less-than comparison is not markup", () => {
		const report = validateDraft({
			bodyMd: HAPPY_BODY.replace("Ayala Park", "Ayala Park (< 40 acres)"),
			allowedUrls: [MEETING_URL, ITEM_URL],
			inputCorpus: HAPPY_CORPUS,
		});
		assert.equal(failuresFor(report.failures, "markup").length, 0);
	});
});

describe("proper names: adjacent allowlist entries", () => {
	const U = "https://x.test/a";
	const names = (text: string) =>
		failuresFor(
			validateDraft({
				bodyMd: `The ${text} is scheduled to meet. [source](${U})`,
				allowedUrls: [U],
				inputCorpus: "CVUSD Board of Education preview for September 17.",
			}).failures,
			"proper_names",
		);

	test("a body's full official name grounds, though it is two entries", () => {
		assert.deepEqual(
			names("Chino Valley Unified School District Board of Education"),
			[],
		);
		assert.deepEqual(names("CVUSD Board of Education"), []);
	});

	test("each half still grounds on its own", () => {
		assert.deepEqual(names("Chino Valley Unified School District"), []);
		assert.deepEqual(names("Board of Education"), []);
	});

	test("a jurisdiction swap is still caught", () => {
		// Why the combinations are enumerated rather than matched by tiling
		// allowlist entries: tiling grounds "Chino" + "Board of Education".
		assert.equal(names("Chino Board of Education").length, 1);
	});
});

describe("Gate 1 — malformed numbers", () => {
	test("a caption-garbled amount fails even when the corpus carries the same garble", () => {
		const r = validateDraft({
			bodyMd: `The council approved $68,42 for paving. [src](${ITEM_URL})\n`,
			allowedUrls: [ITEM_URL],
			inputCorpus: "approved $68,42 for paving",
		});
		assert.equal(
			failuresFor(r.failures, "numeric").some((f) =>
				f.detail.includes("malformed"),
			),
			true,
		);
	});
});

describe("Gate 1 — spoken sentences and designations", () => {
	const corpus =
		"PL26-0014 (General Plan Amendment), PL26-0015 (Site Approval), Non-Residential Development (PL26-0016), **Zone Change (PL26-0017)**. Item 2A1. Item 3C. 3-D printing. The flight of the General Motors TBM-3E Avenger. Chino Library.";
	const names = (text: string) =>
		validateDraft({
			bodyMd: `${text} [src](${ITEM_URL})`,
			allowedUrls: [ITEM_URL],
			inputCorpus: corpus,
		})
			.failures.filter((f) => f.gate === "proper_names")
			.map((f) => f.detail);

	test("a contraction or spoken opener is not a name", () => {
		assert.deepEqual(
			names("Here's one. It's Chino Library. Mostly books."),
			[],
		);
	});

	test("a designation with digits is one word, grounded with or without its label", () => {
		assert.deepEqual(names("It is the General Motors TBM-3E Avenger."), []);
		assert.deepEqual(
			names("Item 2A1 is General Plan Amendment PL26-0014."),
			[],
		);
	});

	test("an invented name or case number still fails", () => {
		assert.equal(names("It's Fabricated Hall.").length, 1);
		assert.equal(names("It is General Plan Amendment PL26-0099.").length, 1);
		assert.equal(names("It is Fabricated Amendment PL26-0014.").length, 1);
		assert.deepEqual(names("Item 2B1 is next."), [
			'item code "2B1" does not appear in the input corpus',
		]);
		for (const label of ["Item 3D", "The item #3D", "The item No. 3D"])
			assert.ok(
				names(`${label} is next.`).some((d) => /item code "3D"/.test(d)),
				label,
			);
		assert.deepEqual(
			names("Item 3C is a 3D printing class with 8x10 prints."),
			[],
		);
	});

	test("a label must belong to the case number beside it", () => {
		assert.equal(names("It is Site Approval PL26-0015.").length, 0);
		assert.equal(names("It is Zone Change PL26-0017.").length, 0);
		assert.equal(names("It is General Plan Amendment PL26-0015.").length, 1);
		assert.equal(names("It is Residential Development PL26-0016.").length, 1);
	});
});
