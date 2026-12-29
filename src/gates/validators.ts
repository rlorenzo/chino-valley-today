// Gate 1: deterministic, paranoid validators that decide whether an LLM draft
// may auto-publish (Tier B) or must be held for human review. Fail = hold.
// A false HOLD costs minutes of human time; a false PASS publishes a
// hallucination. When a rule is ambiguous, this module resolves it toward
// failing. Full rationale and calibration notes: reports/notes/phase1-validators.md
//
// This module is self-contained (no imports) so it has zero coupling to the
// rest of the pipeline and can be unit tested in isolation.

export interface GateInput {
	bodyMd: string; // the draft (markdown), NOT including YAML frontmatter
	allowedUrls: string[]; // the input items' source_urls — the ONLY citable URLs
	inputCorpus: string; // concatenated text of all input items (titles+bodies+meta values)
	// Paragraphs the caller has proved carry no claim (the podcast's questions
	// and reactions). They skip the citation, number and name gates, so the
	// predicate must reject numbers and names itself.
	isFactFree?: (paragraph: string) => boolean;
}

export interface GateFailure {
	gate: "citations" | "numeric" | "proper_names" | "markup";
	detail: string;
	excerpt?: string;
}

export interface GateReport {
	pass: boolean;
	failures: GateFailure[];
	stats: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Shared text helpers
// ---------------------------------------------------------------------------

function collapseWhitespace(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function truncate(s: string, n = 140): string {
	const t = s.trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
}

// Markdown link: [text](url "optional title"). Deliberately does not handle a
// literal ')' inside the URL itself (rare in practice for our sources; a link
// with such a URL would fail closed as an unterminated/garbled link).
const MD_LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

function findLinks(text: string): { text: string; url: string }[] {
	return [...text.matchAll(MD_LINK_RE)].map((m) => ({
		text: m[1],
		url: parseLinkUrl(m[2]),
	}));
}

function parseLinkUrl(raw: string): string {
	const trimmed = raw.trim();
	const spaceIdx = trimmed.search(/\s/); // strip a trailing "title" after the URL
	return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
}

function normalizeUrl(u: string): string {
	const t = u.trim();
	return t.length > 1 && t.endsWith("/") ? t.slice(0, -1) : t;
}

// Replace markdown links with just their link text, and strip bare URLs, so
// numeric/name scanning never trips on IDs or path segments inside a URL.
//
// How a label is spliced depends on the link's position, because two failure
// modes pull in opposite directions:
// - A link in CITATION position — followed by SENTENCE-ENDING punctuation
//   ([.!?]), another link, or the end of the block — is trailing citation
//   chrome ("...for six LLMDs [LLMD item](url)."). Its label is set off by newlines (a
//   sentence boundary for the name tokenizer) so it cannot fuse with
//   adjacent prose into a phantom name like "LLMDs LLMD"; splicing it
//   seamlessly would erase the bracket the whitespace-gap anti-fusion rule
//   relies on. Label text itself stays fully scanned as its own part.
// - A link MID-SENTENCE — followed by more prose — is being used as
//   content ("Maria [Lopez](url) spoke"). Its label splices seamlessly so
//   the reader-visible adjacency stays scanned strictly: a hallucinated
//   composite name split across a link boundary must still fail as a
//   whole sequence, not pass on separately-grounded halves. This includes
//   a link followed by a comma/semicolon/colon continuation ("[Lopez](url),
//   spoke") — non-sentence-ending punctuation means the link is embedded in
//   the clause, not trailing it (Codex follow-up finding: treating ANY
//   punctuation as citation position reopened the composite-name bypass).
//   Nothing is lost by splicing here: post-splice, the surviving punctuation
//   itself blocks fusion with what FOLLOWS via the whitespace-gap rule.
//   A chain of links counts as citation position only if the CHAIN
//   terminates like one — "[A](u) [B](u)." is chrome, but "[A](u) [B](u),
//   spoke" is not (Codex finding: accepting 'another link' unconditionally
//   reopened the bypass with a decoy second link).
// Residual (documented, accepted): a composite name whose final token(s)
// are sentence-final citation-position labels scans as separate parts —
// "said Maria [Lopez](url)." and its chain variant "said Maria
// [Lopez](url) [source](url)." are indistinguishable, without semantics,
// from the LLMDs false positive; closing this would mean fusing every
// trailing label and re-holding good drafts. Gate 2's judge still reviews
// names in the rendered draft, and Tier B failures fail closed to held/.
const MD_LINK_HEAD_RE = /^\[[^\]]*\]\([^)]+\)/;
function isCitationTail(text: string, from: number): boolean {
	let i = from;
	for (;;) {
		while (i < text.length && /\s/.test(text[i])) i++;
		if (i >= text.length) return true;
		const ch = text[i];
		if (ch === "." || ch === "!" || ch === "?") return true;
		const link = text.slice(i).match(MD_LINK_HEAD_RE);
		if (link) {
			i += link[0].length;
			continue;
		}
		return false;
	}
}
function stripLinksToText(text: string): string {
	return text
		.replace(/\[([^\]]*)\]\([^)]+\)/g, (m, label: string, offset: number) =>
			isCitationTail(text, offset + m.length) ? `\n${label}\n` : label,
		)
		.replace(/https?:\/\/\S+/g, "\n");
}

// ---------------------------------------------------------------------------
// Block parsing (shared structure for all three gates)
// ---------------------------------------------------------------------------

type BlockKind =
	| "heading"
	| "hr"
	| "footer"
	| "list-fact"
	| "list-pure-link"
	| "paragraph";

interface Block {
	kind: BlockKind;
	raw: string; // original text of the block (or list item), links intact
}

const HR_RE = /^(-{3,}|\*{3,}|_{3,})$/;
const HEADING_RE = /^#{1,6}\s+/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const PURE_LINK_ITEM_RE = /^\[[^\]]*\]\([^)]+\)[.,;:]?$/;
// Hallmarks of DISCLOSURE_FOOTER (src/pipeline/posts.ts). Matching on these
// phrases — rather than "content after the last hr" alone — means a stray
// `---` divider inside genuine draft prose does not silently exempt
// everything after it from every gate. See "Footer detection" in the report.
const FOOTER_MARKER_RE = /generated from public records|corrections:/i;
const HTML_TAG_RE = /<[a-z!/?]/i;

// A markdown list arrives as ONE blank-line-delimited chunk, but each item is
// gated separately — a bullet stating a fact needs its own citation. Continuation
// lines are folded into the item they belong to.
function splitListItems(lines: string[]): string[] {
	const items: string[] = [];
	let current: string[] | null = null;
	for (const line of lines) {
		if (LIST_ITEM_RE.test(line)) {
			if (current) items.push(current.join(" "));
			current = [line.replace(LIST_ITEM_RE, "")];
		} else if (current) {
			current.push(line.trim());
		}
	}
	if (current) items.push(current.join(" "));
	return items;
}

// One blank-line-delimited chunk -> the block(s) it contributes. A list chunk is
// the only one that yields more than one block.
function classifyChunk(trimmed: string): Block[] {
	if (HR_RE.test(trimmed)) return [{ kind: "hr", raw: trimmed }];

	const lines = trimmed.split("\n");
	if (lines.length === 1 && HEADING_RE.test(lines[0])) {
		return [{ kind: "heading", raw: trimmed }];
	}

	if (LIST_ITEM_RE.test(lines[0])) {
		return splitListItems(lines)
			.map((item) => item.trim())
			.filter((item) => item !== "")
			.map((item) => ({
				kind: PURE_LINK_ITEM_RE.test(item) ? "list-pure-link" : "list-fact",
				raw: item,
			}));
	}

	return [{ kind: "paragraph", raw: trimmed }];
}

// The LAST horizontal-rule block, if everything after it carries the disclosure
// footer's hallmark phrases, is reclassified (along with that hr block) as
// 'footer' and excluded from every gate. If the trailing text does NOT look like
// the known footer, the hr stays a plain (exempt) hr and whatever follows is
// gated normally — a deliberate fail-closed choice over "trust every trailing
// ---", which would let a draft exempt itself from every check by ending in one.
function markDisclosureFooter(blocks: Block[]): Block[] {
	let lastHr = -1;
	for (let i = 0; i < blocks.length; i++) {
		if (blocks[i].kind === "hr") lastHr = i;
	}
	if (lastHr === -1) return blocks;

	const trailing = blocks
		.slice(lastHr + 1)
		.map((b) => b.raw)
		.join("\n");
	if (!FOOTER_MARKER_RE.test(trailing)) return blocks;

	return blocks.map((b, i) =>
		i >= lastHr ? { ...b, kind: "footer" as const } : b,
	);
}

function parseBlocks(bodyMd: string): Block[] {
	const chunks = bodyMd.replace(/\r\n/g, "\n").split(/\n[ \t]*\n+/);
	const blocks = chunks
		.map((chunk) => chunk.trim())
		.filter((chunk) => chunk !== "")
		.flatMap(classifyChunk);
	return markDisclosureFooter(blocks);
}

// ---------------------------------------------------------------------------
// Gate 1a — citations
// ---------------------------------------------------------------------------
//
// Rules (exact):
// 1. The draft is split into blank-line-delimited blocks. List blocks are
//    further split so each list item is evaluated on its own.
// 2. EXEMPT from the "must contain a link" requirement (not substantive):
//    - headings (`#`..`######` lines)
//    - horizontal rules (`---`, `***`, `___` alone on a line)
//    - the disclosure footer: the trailing region starting at the LAST hr
//      block, when what follows that hr matches the known footer phrasing
//      (see FOOTER_MARKER_RE above)
//    - "pure link" list items: a list item whose entire content (after the
//      marker) is nothing but a single markdown link, e.g. "- [Agenda](url)".
//      These trivially contain a link already; the exemption matters because
//      they are reference/source-list entries, not fact claims, so they are
//      not counted toward "the draft has substantive content" below.
// 3. Every remaining block (prose paragraphs, and list items that state a
//    fact) — "substantive" blocks — MUST contain at least one markdown link.
// 4. A draft with ZERO substantive blocks (empty draft, or headings-only
//    draft) fails outright — a paranoid draft is not "vacuously cited".
// 5. Every markdown link URL found anywhere in the non-footer draft (including
//    headings and pure-link list items) must be an EXACT member of
//    allowedUrls after normalizing a single trailing slash on both sides.
//    No prefix/partial matches.
function runCitationsGate(
	blocks: Block[],
	allowedUrls: string[],
): { failures: GateFailure[]; stats: Record<string, number> } {
	const failures: GateFailure[] = [];
	const allowed = new Set(allowedUrls.map(normalizeUrl));

	const substantive = blocks.filter(
		(b) => b.kind === "paragraph" || b.kind === "list-fact",
	);
	const scannable = blocks.filter((b) => b.kind !== "footer");

	if (substantive.length === 0) {
		failures.push({
			gate: "citations",
			detail:
				"draft has no substantive content (no paragraphs or fact-bearing list items found)",
		});
	}

	let uncited = 0;
	for (const b of substantive) {
		if (findLinks(b.raw).length === 0) {
			uncited++;
			failures.push({
				gate: "citations",
				detail: "substantive block has no citation link",
				excerpt: truncate(b.raw),
			});
		}
	}

	let linksTotal = 0;
	let disallowed = 0;
	for (const b of scannable) {
		for (const link of findLinks(b.raw)) {
			linksTotal++;
			if (!allowed.has(normalizeUrl(link.url))) {
				disallowed++;
				failures.push({
					gate: "citations",
					detail: `link URL is not in the allowed source list: ${link.url}`,
					excerpt: truncate(b.raw),
				});
			}
		}
	}

	return {
		failures,
		stats: {
			blocksTotal: blocks.length,
			substantiveBlocks: substantive.length,
			uncitedBlocks: uncited,
			linksTotal,
			linksDisallowed: disallowed,
		},
	};
}

// ---------------------------------------------------------------------------
// Gate 1b — numeric consistency
// ---------------------------------------------------------------------------

const MONTH_NAMES = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
];
const MONTH_INDEX: Record<string, number> = {};
for (let i = 0; i < MONTH_NAMES.length; i++) MONTH_INDEX[MONTH_NAMES[i]] = i;
const MONTH_ABBR: Record<string, number> = {
	jan: 0,
	feb: 1,
	mar: 2,
	apr: 3,
	jun: 5,
	jul: 6,
	aug: 7,
	sep: 8,
	sept: 8,
	oct: 9,
	nov: 10,
	dec: 11,
};
const MONTH_ALT = Object.keys(MONTH_INDEX)
	.concat(Object.keys(MONTH_ABBR))
	.join("|");
function monthLookup(word: string): number | undefined {
	const w = word.toLowerCase();
	return w in MONTH_INDEX ? MONTH_INDEX[w] : MONTH_ABBR[w];
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

interface Span {
	start: number;
	end: number;
}
function overlaps(span: Span, consumed: Span[]): boolean {
	return consumed.some((c) => span.start < c.end && span.end > c.start);
}

interface DateMatch extends Span {
	key: string; // canonical YYYY-MM-DD
	raw: string;
}

// 40 characters either side of the offending span. That window is what makes a
// numeric or proper-name failure actionable in the dashboard: the bare token
// ("2026-08-11", "Two ABC") rarely shows a reviewer where it came from.
function contextAround(
	text: string,
	span: { start: number; end: number },
): string {
	return truncate(text.slice(Math.max(0, span.start - 40), span.end + 40));
}

// Shared tail of every date-format branch below: reject impossible calendar
// values, then record the match with a normalised YYYY-MM-DD key. `month1` is
// 1-based; monthLookup() returns 0-based, so its callers pass `mo + 1` and an
// unmatched month arrives as NaN, which the range check rejects.
function addDate(
	out: DateMatch[],
	m: RegExpMatchArray,
	year: number,
	month1: number,
	day: number,
): void {
	if (!(month1 >= 1 && month1 <= 12 && day >= 1 && day <= 31)) return;
	const start = m.index ?? 0;
	out.push({
		start,
		end: start + m[0].length,
		key: `${year}-${pad2(month1)}-${pad2(day)}`,
		raw: m[0],
	});
}

function extractDates(text: string): DateMatch[] {
	const out: DateMatch[] = [];

	// Digit-group boundaries use (?<!\d)/(?!\d) rather than \b: \b does not
	// fire between a digit and a following LETTER (both are \w), so a plain
	// \b-anchored regex misses "2026-08-11" when it is immediately followed by
	// "T" in a full ISO-8601 timestamp ("2026-08-11T00:25:00.000Z") — exactly
	// the format occurred_at is stored in throughout the DB. Confirmed via
	// calibration against real corpus text (reports/notes/phase1-validators.md).
	for (const m of text.matchAll(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g)) {
		addDate(out, m, Number(m[1]), Number(m[2]), Number(m[3]));
	}

	for (const m of text.matchAll(
		/(?<!\d)(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?!\d)/g,
	)) {
		const yRaw = Number(m[3]);
		addDate(
			out,
			m,
			yRaw < 100 ? 2000 + yRaw : yRaw,
			Number(m[1]),
			Number(m[2]),
		);
	}

	const monthDayYearRe = new RegExp(
		`\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d)`,
		"gi",
	);
	for (const m of text.matchAll(monthDayYearRe)) {
		const mo = monthLookup(m[1]);
		addDate(out, m, Number(m[3]), (mo ?? Number.NaN) + 1, Number(m[2]));
	}

	const dayMonthYearRe = new RegExp(
		`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_ALT})\\.?,?\\s+(\\d{4})(?!\\d)`,
		"gi",
	);
	for (const m of text.matchAll(dayMonthYearRe)) {
		const mo = monthLookup(m[2]);
		addDate(out, m, Number(m[3]), (mo ?? Number.NaN) + 1, Number(m[1]));
	}

	return out;
}

/**
 * Spoken dates ("September 8") whose month and day appear together nowhere in
 * the corpus. A date with no year is only a bare number to the numeric gate.
 */
export function ungroundedMonthDays(text: string, corpus: string): string[] {
	const re = new RegExp(`\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?!\\d)`, "gi");
	const monthDays = (s: string) =>
		[...s.matchAll(re)]
			.filter((m) => /^[A-Z]/.test(m[0])) // "may 10 people" is not a date
			.map((m) => ({
				raw: m[0],
				key: `${pad2((monthLookup(m[1]) ?? Number.NaN) + 1)}-${pad2(Number(m[2]))}`,
			}));
	const known = new Set([
		...extractDates(corpus).map((d) => d.key.slice(5)),
		...monthDays(corpus).map((d) => d.key),
	]);
	return monthDays(text)
		.filter((d) => !known.has(d.key))
		.map((d) => d.raw);
}

interface TimeMatch extends Span {
	key: string; // loose "H:MM", meridiem-independent
	raw: string;
}

// Compares clock-face digits only; a bare "6:00" in the corpus grounds a
// draft's "6:00 p.m." even without a repeated meridiem marker. See report's
// "known blind spots" for the AM/PM disambiguation tradeoff this implies.
function extractTimes(text: string): TimeMatch[] {
	const out: TimeMatch[] = [];
	const re = /\b(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?)?\b/gi;
	for (const m of text.matchAll(re)) {
		const h = Number(m[1]);
		const mm = m[2];
		if (h >= 0 && h <= 23) {
			out.push({
				start: m.index,
				end: m.index + m[0].length,
				key: `${h}:${mm}`,
				raw: m[0],
			});
		}
	}
	return out;
}

interface TallyMatch extends Span {
	a: number;
	b: number;
	raw: string;
}

// Vote tallies like "5-0", "4-1". Guards: both halves <= 15 (generous upper
// bound for a local governing body's membership — tune here if a covered
// body is larger), and not part of a longer hyphen chain (excludes
// hyphenated dates like "8-12-2026", which this gate does not otherwise
// parse as a date — see report).
function extractTallies(text: string): TallyMatch[] {
	const out: TallyMatch[] = [];
	const re = /(?<!\d-)\b(\d{1,2})-(\d{1,2})\b(?!-\d)/g;
	for (const m of text.matchAll(re)) {
		const a = Number(m[1]);
		const b = Number(m[2]);
		if (a <= 15 && b <= 15) {
			out.push({ start: m.index, end: m.index + m[0].length, a, b, raw: m[0] });
		}
	}
	return out;
}

const NUM_RE =
	/\$?\d{1,3}(?:,\d{3})+(?:\.\d+)?(?:\s*(?:%|percent|per\s?cent))?|\$?\d+(?:\.\d+)?(?:\s*(?:%|percent|per\s?cent))?/gi;

interface NumMatch extends Span {
	value: number;
	raw: string;
}

function extractGenericNumbers(text: string): NumMatch[] {
	const out: NumMatch[] = [];
	for (const m of text.matchAll(NUM_RE)) {
		const value = normalizeNumberForCompare(m[0]);
		if (value !== null)
			out.push({
				start: m.index,
				end: m.index + m[0].length,
				value,
				raw: m[0],
			});
	}
	return out;
}

function normalizeNumberForCompare(raw: string): number | null {
	const cleaned = raw
		.replace(/percent|per\s?cent/gi, "")
		.replace(/[$,%]/g, "")
		.trim();
	if (cleaned === "" || cleaned === ".") return null;
	const n = Number(cleaned);
	return Number.isFinite(n) ? n : null;
}

function runNumericGate(
	scanText: string,
	inputCorpus: string,
): { failures: GateFailure[]; stats: Record<string, number> } {
	const failures: GateFailure[] = [];

	const draftDates = extractDates(scanText);
	const corpusDateKeys = new Set(extractDates(inputCorpus).map((d) => d.key));
	const consumed: Span[] = [];
	let datesFailed = 0;
	for (const d of draftDates) {
		consumed.push(d);
		if (!corpusDateKeys.has(d.key)) {
			datesFailed++;
			failures.push({
				gate: "numeric",
				detail: `date "${d.raw}" (${d.key}) does not appear in the input corpus in any recognized form`,
				excerpt: contextAround(scanText, d),
			});
		}
	}

	const draftTimes = extractTimes(scanText).filter(
		(t) => !overlaps(t, consumed),
	);
	const corpusTimeKeys = new Set(extractTimes(inputCorpus).map((t) => t.key));
	let timesFailed = 0;
	for (const t of draftTimes) {
		consumed.push(t);
		if (!corpusTimeKeys.has(t.key)) {
			timesFailed++;
			failures.push({
				gate: "numeric",
				detail: `time "${t.raw}" does not appear in the input corpus`,
				excerpt: contextAround(scanText, t),
			});
		}
	}

	const draftTallies = extractTallies(scanText).filter(
		(t) => !overlaps(t, consumed),
	);
	const corpusNumberSet = new Set(
		extractGenericNumbers(inputCorpus).map((n) => n.value),
	);
	let talliesFailed = 0;
	for (const t of draftTallies) {
		consumed.push(t);
		const literalPresent = inputCorpus.includes(`${t.a}-${t.b}`);
		const partsPresent = corpusNumberSet.has(t.a) && corpusNumberSet.has(t.b);
		if (!literalPresent && !partsPresent) {
			talliesFailed++;
			failures.push({
				gate: "numeric",
				detail: `vote tally "${t.raw}" not corroborated by the input corpus (neither the literal tally nor both counts independently found)`,
				excerpt: contextAround(scanText, t),
			});
		}
	}

	const draftNumbers = extractGenericNumbers(scanText).filter(
		(n) => !overlaps(n, consumed),
	);
	let numbersFailed = 0;
	for (const n of draftNumbers) {
		if (!corpusNumberSet.has(n.value)) {
			numbersFailed++;
			failures.push({
				gate: "numeric",
				detail: `number "${n.raw.trim()}" does not appear in the input corpus`,
				excerpt: contextAround(scanText, n),
			});
		}
	}

	// "$68,42" is a caption garble. It tokenizes as two small numbers that
	// each ground on their own, so it is caught on the raw text: a dollar
	// amount never has a 1-2 digit group after a comma (bake-off, 2026-11-01).
	for (const m of scanText.matchAll(/\$\d{1,3},\d{1,2}(?![\d,])/g)) {
		numbersFailed++;
		failures.push({
			gate: "numeric",
			detail: `amount "${m[0]}" is malformed (comma not followed by three digits); likely a transcript error`,
			excerpt: contextAround(scanText, {
				start: m.index,
				end: m.index + m[0].length,
			}),
		});
	}

	return {
		failures,
		stats: {
			datesChecked: draftDates.length,
			datesFailed,
			timesChecked: draftTimes.length,
			timesFailed,
			talliesChecked: draftTallies.length,
			talliesFailed,
			numbersChecked: draftNumbers.length,
			numbersFailed,
		},
	};
}

// ---------------------------------------------------------------------------
// Gate 1c — proper-name whitelist
// ---------------------------------------------------------------------------

const WEEKDAYS = [
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
	"sunday",
];
const MONTH_ABBR_DISPLAY = [
	"jan",
	"feb",
	"mar",
	"apr",
	"jun",
	"jul",
	"aug",
	"sep",
	"sept",
	"oct",
	"nov",
	"dec",
];
const US_STATES = [
	"alabama",
	"alaska",
	"arizona",
	"arkansas",
	"california",
	"colorado",
	"connecticut",
	"delaware",
	"florida",
	"georgia",
	"hawaii",
	"idaho",
	"illinois",
	"indiana",
	"iowa",
	"kansas",
	"kentucky",
	"louisiana",
	"maine",
	"maryland",
	"massachusetts",
	"michigan",
	"minnesota",
	"mississippi",
	"missouri",
	"montana",
	"nebraska",
	"nevada",
	"new hampshire",
	"new jersey",
	"new mexico",
	"new york",
	"north carolina",
	"north dakota",
	"ohio",
	"oklahoma",
	"oregon",
	"pennsylvania",
	"rhode island",
	"south carolina",
	"south dakota",
	"tennessee",
	"texas",
	"utah",
	"vermont",
	"virginia",
	"washington",
	"west virginia",
	"wisconsin",
	"wyoming",
	"district of columbia",
];

// Whole-phrase, case-insensitive exemptions. Checked against the fully
// stripped (title- and sentence-initial-word-stripped) candidate phrase —
// see stripTitleAndLead() below. Keep this list small and specific; it is a
// documented, auditable tuning knob (reports/notes/phase1-validators.md).
export const BUILTIN_ALLOWLIST: readonly string[] = [
	...WEEKDAYS,
	...MONTH_NAMES,
	...MONTH_ABBR_DISPLAY,
	...US_STATES,
	"ca",
	"us",
	"usa",
	"united states",
	"chino",
	"chino hills",
	"chino valley",
	"city of chino",
	"city of chino hills",
	"san bernardino",
	"san bernardino county",
	"city council",
	"chino city council",
	"chino hills city council",
	"planning commission",
	"chino planning commission",
	"chino hills planning commission",
	"cvusd",
	"chino valley unified school district",
	"board of education",
	// The two above, written end to end, which is the body's full official name
	// and what a generator reaches for when a turn needs it spelled out.
	// findNameSequences fuses adjacent capitalised words into ONE candidate, so
	// a run built from two allowlisted entries matches neither and cannot
	// ground — it held the W39 episode on a name that was entirely correct.
	// Enumerated rather than fixed by tiling the allowlist per token: tiling
	// would also wave through "Chino Board of Education", and keeping a
	// jurisdiction swap catchable is the reason "Chino Hills High School" still
	// fails. Same reasoning as the city council entries above.
	"chino valley unified school district board of education",
	"cvusd board of education",
	"chino valley today",
	"alcoholic beverage control",
	"department of alcoholic beverage control",
	"abc",
	"national weather service",
	"nws",
];
const BUILTIN_ALLOWLIST_SET = new Set(
	BUILTIN_ALLOWLIST.map((s) => s.toLowerCase()),
);

// Calendar vocabulary only. Used for the multi-token exemption below, which
// must stay narrower than BUILTIN_ALLOWLIST: several allowlisted place names
// double as personal names ("Georgia Washington", "Virginia"), so a
// whole-allowlist token rule would let an invented person through.
const WEEKDAY_SET = new Set(WEEKDAYS);
const MONTH_WORD_SET = new Set([...MONTH_NAMES, ...MONTH_ABBR_DISPLAY]);

// A date names at most one weekday and one month: "Monday August 24th". Two
// month words in a row is a person, not a date — "April May" and "June May"
// are full names a draft can invent, and a plain calendar-word test would
// wave them through ungrounded.
/** The candidate with any trailing weekday/month words removed, or null. */
function stripTrailingDateWords(tokens: string[]): string[] | null {
	let end = tokens.length;
	while (end > 1) {
		const word = tokens[end - 1].toLowerCase();
		if (!WEEKDAY_SET.has(word) && !MONTH_WORD_SET.has(word)) break;
		end--;
	}
	return end === tokens.length ? null : tokens.slice(0, end);
}

function isDateRun(tokens: string[]): boolean {
	let weekdays = 0;
	let months = 0;
	for (const token of tokens) {
		const word = token.toLowerCase();
		if (WEEKDAY_SET.has(word)) weekdays++;
		else if (MONTH_WORD_SET.has(word)) months++;
		else return false;
	}
	return weekdays <= 1 && months <= 1;
}

// Single-token exemption, ONLY when the token is the first word of a
// sentence (capitalized purely by sentence-initial position, not because it
// is a name). Generic English function words plus a handful of
// meeting-recap-genre institutional nouns that otherwise start sentences
// constantly in this domain ("Council approved...", "Staff recommended...").
const SENTENCE_INITIAL_COMMON_WORDS: readonly string[] = [
	"the",
	"a",
	"an",
	"this",
	"that",
	"these",
	"those",
	"it",
	"he",
	"she",
	"they",
	"we",
	"i",
	"if",
	"when",
	"while",
	"after",
	"before",
	"during",
	"on",
	"in",
	"at",
	"according",
	"under",
	"following",
	"because",
	"although",
	"though",
	"but",
	"and",
	"or",
	"so",
	"yet",
	"for",
	"with",
	"without",
	"within",
	"once",
	"as",
	"since",
	"until",
	"unless",
	"meanwhile",
	"however",
	"therefore",
	"additionally",
	"also",
	// Determiners, quantifiers, numerals, possessives and place/time adverbs.
	// These are the words a generator reaches for to open a sentence, and the
	// reason they flag is that the generator supplies them and the source does
	// not: "Another extreme heat warning" over a corpus that says "An extreme
	// heat warning" held the 2026-W38 podcast, because a podcast turn makes
	// every sentence sentence-initial. A content word in that slot ("Expected
	// highs...", "Severe weather...") is quoted from the corpus and grounds
	// itself, so only this closed function-word class needs listing — and it
	// is listed to completion deliberately. A 'missing' word here is a held
	// episode; a spurious one costs nothing, since nobody is named "Neither"
	// and stripping the lead still checks whatever follows it.
	"another",
	"each",
	"every",
	"all",
	"any",
	"both",
	"either",
	"neither",
	"none",
	"no",
	"not",
	"few",
	"several",
	"many",
	"much",
	"more",
	"less",
	"fewer",
	"most",
	"some",
	"such",
	"enough",
	"other",
	"one",
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
	"first",
	"second",
	"third",
	"next",
	"last",
	"my",
	"our",
	"your",
	"you",
	"his",
	"her",
	"their",
	"its",
	"there",
	"here",
	"now",
	"then",
	"still",
	// Openers of spoken answers and questions.
	"what",
	"who",
	"how",
	"why",
	"where",
	"which",
	"is",
	"are",
	"was",
	"were",
	"do",
	"does",
	"did",
	"yes",
	"okay",
	"well",
	"just",
	"only",
	"even",
	"mostly",
	"nearly",
	"almost",
	"depends",
	"earlier",
	// Podcast handoffs and signposts the generator prompt asks for.
	"thanks",
	"turning",
	"staying",
	"moving",
	"right",
	"later",
	"back",
	"finally",
	"separately",
	"elsewhere",
	"instead",
	"from",
	"by",
	"to",
	"about",
	"between",
	"over",
	"through",
	"across",
	"despite",
	"beyond",
	"council",
	"commission",
	"board",
	"committee",
	"members",
	"member",
	"councilmembers",
	"trustees",
	"staff",
	"residents",
	"officials",
	"voters",
	"attendees",
	"meeting",
	// The nouns a turn opens with when it introduces a list rather than names
	// a body. "Events include a community science bioblitz" read "Events" as
	// an unsourced proper name and held the W38 episode.
	"event",
	"events",
	"program",
	"programs",
	"activity",
	"activities",
	"class",
	"classes",
	"highlights",
	"services",
	"registration",
	"tickets",
	"families",
	"students",
	"parents",
	"volunteers",
	"item",
	"agenda",
	"motion",
	"vote",
	"public",
	"city",
	"district",
	"department",
	"police",
	"fire",
	"date",
	"time",
	"location",
	"status",
	"type",
	"source",
];
const SENTENCE_INITIAL_SET = new Set(
	SENTENCE_INITIAL_COMMON_WORDS.map((s) => s.toLowerCase()),
);

// Role/title words stripped from the LEADING position of a candidate
// sequence regardless of sentence position (titles occur mid-sentence too:
// "said Councilmember Maria Lopez"). This lets a titled reference pass on
// the strength of the bare name being grounded in the corpus, even if the
// corpus never repeats the title — while a garbled name underneath a valid
// title still fails, because the check runs on the name that remains.
const TITLE_WORDS: readonly string[] = [
	"mayor",
	"councilmember",
	"councilman",
	"councilwoman",
	"superintendent",
	"officer",
	"detective",
	"deputy",
	"sergeant",
	"captain",
	"chief",
	"commissioner",
	"trustee",
	"president",
	"chair",
	"vicechair",
	"judge",
	"sheriff",
	"dr",
	"mr",
	"mrs",
	"ms",
	"principal",
	"director",
	"administrator",
	"lieutenant",
	"governor",
	"senator",
	"assemblymember",
	"supervisor",
];
const TITLE_WORDS_SET = new Set(TITLE_WORDS.map((s) => s.toLowerCase()));

// Lowercase particles allowed WITHIN a name/entity sequence without breaking
// it (only when they sit between two capitalized tokens): "City of Chino",
// "Maria de la Cruz". Deliberately small — "and"/"the" are excluded so e.g.
// "Maria Lopez and Curtis Burton" is NOT joined into one unmatchable phrase.
const CONNECTORS = new Set([
	"of",
	"de",
	"la",
	"del",
	"da",
	"van",
	"von",
	"der",
]);

// Clock-face and timezone markers. They scan as capitalized words and sit
// directly beside weekday names, so without this they fuse into candidates
// like "PM Thursday" that name nothing and can never ground: the NWS corpus
// writes "8 PM PDT Thursday" while a draft naturally drops the zone, so the
// two spellings are never contiguous. Treated as a sequence BREAKER rather
// than stripped off the front, because the marker turns up on either side of
// the weekday ("Thursday PM", "8 PM Thursday") and in the middle of a run;
// breaking is position-independent, so all of those reduce to the bare
// weekday, which the allowlist already covers. A real name beside a marker is
// still checked on its own — "8 PM Rialto Bandshell" still reports "Rialto
// Bandshell" — which front-stripping could only manage in one position.
// Deliberately limited to the markers this Pacific-time pipeline actually
// emits: the ambiguous two-letter zones (MT, CT, ET, PT) are excluded because
// they collide with real names like "Mt Baldy" and would punch holes in the
// gate in exchange for zones no source here produces.
const CLOCK_WORDS = new Set(["am", "pm", "pdt", "pst"]);

// A token may seed or extend a name sequence only if it is capitalized and is
// not one of those markers.
function isNameToken(text: string): boolean {
	return /^[A-Z]/.test(text) && !CLOCK_WORDS.has(text.toLowerCase());
}

// A street suffix is written short in the record and long in speech: the ABC
// feed says "4125 Riverside Dr" and an episode read aloud says "Riverside
// Drive", which is the correct editorial choice for audio and which the corpus
// can never match. Canonicalising both sides to the abbreviation lets either
// spelling ground the other. Long form to the abbreviation public records use.
const STREET_SUFFIX: Record<string, string> = {
	drive: "dr",
	avenue: "ave",
	street: "st",
	boulevard: "blvd",
	road: "rd",
	lane: "ln",
	court: "ct",
	place: "pl",
	parkway: "pkwy",
	highway: "hwy",
	circle: "cir",
	terrace: "ter",
};
const STREET_SUFFIX_RE = new RegExp(
	`\\b(${Object.keys(STREET_SUFFIX).join("|")})\\b`,
	"g",
);
// Expects already-lowercased text, as both the corpus variants and the name
// candidates are by the time they are compared.
function canonSuffix(lowered: string): string {
	return lowered.replace(STREET_SUFFIX_RE, (w) => STREET_SUFFIX[w] ?? w);
}

// Plain `includes` lets a canonicalised suffix land inside a longer word:
// "Oak Street" becomes "oak st" and would ground against "Oak Station".
// Require a non-letter on both sides of the match instead.
function containsPhrase(haystack: string, needle: string): boolean {
	const isWordChar = (c: string | undefined) =>
		c !== undefined && /[a-z0-9]/.test(c);
	for (let i = haystack.indexOf(needle); i !== -1; ) {
		if (
			!isWordChar(haystack[i - 1]) &&
			!isWordChar(haystack[i + needle.length])
		)
			return true;
		i = haystack.indexOf(needle, i + 1);
	}
	return false;
}

// Digits stay inside a token so a designation ("TBM-3E") is one word.
// One that starts with a digit is not a name: "7th" belongs to the numeric gate
// and "2A1" to ITEM_CODE_RE.
const WORD_RE = /(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9'-]*/g;
// An agenda item code. The numeric gate sees only its digits, so 2B1 would pass
// for 2A1. A bare "3D" or "5K" is a word; "Item 2B" is a code.
const ITEM_CODE_RE =
	/(?<![A-Za-z0-9$.,-])(?:\d+[A-Z]\d+|(?<=\b[Ii]tem (?:#|[Nn]o\. )?)\d+[A-Z])(?![A-Za-z0-9-])/g;
// A colon ends a sentence part too, so the word after a label starts a new
// one. Without this a speaker or field label eats the sentence-initial slot
// ("**Dan:** On Monday..." makes "Dan" initial, never "On"), and the leading
// article/preposition strip in stripTitleAndLead never fires — "On Monday
// September" then goes to the corpus check with the preposition attached and
// can never ground. Held the 2026-W38 podcast on six such phrases.
// Markdown emphasis is consumed with the whitespace so "**Dan:** On" breaks;
// "7:30 PM" does not, since a time has no whitespace after its colon.
const SENTENCE_BOUNDARY_RE = /(?<=[.!?])\s+|(?<=:)[\s*_]+|\n+/g;

interface Token {
	text: string;
	start: number;
	end: number;
	sentenceInitial: boolean;
}

// Splits into sentence-like parts with their offset into the ORIGINAL text
// preserved, so downstream excerpts stay accurate. Treats markdown block/line
// breaks as boundaries too, in addition to terminal punctuation.
function splitSentences(text: string): { text: string; start: number }[] {
	const parts: { text: string; start: number }[] = [];
	let lastIndex = 0;
	for (const m of text.matchAll(SENTENCE_BOUNDARY_RE)) {
		parts.push({ text: text.slice(lastIndex, m.index), start: lastIndex });
		lastIndex = m.index + m[0].length;
	}
	parts.push({ text: text.slice(lastIndex), start: lastIndex });
	return parts;
}

// Tokens grouped by sentence part — a name-like sequence must never be
// allowed to span a sentence boundary (e.g. "...Ayala Park. Item detail"
// must NOT read as one sequence "Ayala Park Item").
function tokenizeBySentence(text: string): Token[][] {
	return splitSentences(text).map(({ text: part, start }) => {
		const tokens: Token[] = [];
		let first = true;
		for (const m of part.matchAll(WORD_RE)) {
			tokens.push({
				text: m[0],
				start: start + m.index,
				end: start + m.index + m[0].length,
				sentenceInitial: first,
			});
			first = false;
		}
		return tokens;
	});
}

// Strips a leading sentence-initial common word, then a leading title word,
// from a candidate name-like sequence. Returns null if nothing is left
// (fully exempt — e.g. "The" alone, or a bare title with no name attached).
function stripTitleAndLead(
	tokens: string[],
	sentenceInitial: boolean,
): string[] | null {
	let t = tokens;
	let leadIsSentenceInitial = sentenceInitial;
	if (
		leadIsSentenceInitial &&
		t.length > 0 &&
		SENTENCE_INITIAL_SET.has(
			// "Here's", "It's" and "Didn't" open a sentence like "Here", "It", "Did".
			t[0].toLowerCase().replace(/(?:n't|'(?:s|re|ve|ll|d|m))$/, ""),
		)
	) {
		t = t.slice(1);
		leadIsSentenceInitial = false; // only the true first word gets this exemption
	}
	if (t.length > 0 && TITLE_WORDS_SET.has(t[0].toLowerCase())) {
		t = t.slice(1);
	} else if (
		t.length > 1 &&
		t[0].toLowerCase() === "council" &&
		t[1].toLowerCase() === "member"
	) {
		t = t.slice(2);
	}
	return t.length === 0 ? null : t;
}

// Two tokens only join into one sequence if the ORIGINAL text between them is
// pure whitespace. Without this, punctuation-separated capitalized words that
// have nothing to do with each other get fused into one bogus multi-word
// "name" that can never be grounded — e.g. a markdown bold label followed by
// its value ("**Date:** August") or a comma-separated list ("Smith, Jones").
// Confirmed as a real false-positive source via calibration against real
// Tier A posts (reports/notes/phase1-validators.md).
function isWhitespaceGap(text: string, start: number, end: number): boolean {
	return /^\s*$/.test(text.slice(start, end));
}

function findNameSequences(
	text: string,
): { phrase: string; sentenceInitial: boolean; start: number; end: number }[] {
	const out: {
		phrase: string;
		sentenceInitial: boolean;
		start: number;
		end: number;
	}[] = [];
	for (const tokens of tokenizeBySentence(text)) {
		let i = 0;
		while (i < tokens.length) {
			if (!isNameToken(tokens[i].text)) {
				i++;
				continue;
			}
			const seq: Token[] = [tokens[i]];
			let j = i + 1;
			while (j < tokens.length) {
				const prevEnd = tokens[j - 1].end;
				if (
					isNameToken(tokens[j].text) &&
					isWhitespaceGap(text, prevEnd, tokens[j].start)
				) {
					seq.push(tokens[j]);
					j++;
				} else if (
					CONNECTORS.has(tokens[j].text.toLowerCase()) &&
					isWhitespaceGap(text, prevEnd, tokens[j].start) &&
					j + 1 < tokens.length &&
					isNameToken(tokens[j + 1].text) &&
					isWhitespaceGap(text, tokens[j].end, tokens[j + 1].start)
				) {
					seq.push(tokens[j], tokens[j + 1]);
					j += 2;
				} else {
					break;
				}
			}
			out.push({
				phrase: seq.map((t) => t.text).join(" "),
				sentenceInitial: seq[0].sentenceInitial,
				start: seq[0].start,
				end: seq[seq.length - 1].end,
			});
			i = j;
		}
	}
	return out;
}

function runProperNamesGate(
	scanText: string,
	inputCorpus: string,
): { failures: GateFailure[]; stats: Record<string, number> } {
	const failures: GateFailure[] = [];
	// A run of dotted single letters is ONE abbreviation, not several words, so
	// it is closed up first: the corpus writes "8 p.m. Thursday" and "U.S.
	// Forest Service" where the draft writes "8 PM Thursday" and "US Forest
	// Service", and WORD_RE cannot produce a dotted candidate to match the long
	// form with. Without this the period pass below splits them into "p m" and
	// "u s" and the undotted spelling can never ground, at any position in a
	// candidate. Held the 2026-W38 podcast three times over in one draft.
	// The next letter must itself be dotted, so a lone initial before a real
	// word is untouched ("grade B. I asked" must not become "grade bi asked").
	//
	// Both forms are kept and a candidate grounds if EITHER contains it, because
	// a run of dotted initials is written both ways in drafts: the corpus
	// "J. R. R. Tolkien" collapses to "jrr tolkien" for a draft writing
	// "J.R.R. Tolkien", but a draft writing "J R R Tolkien" needs the spaced
	// form. Periods become spaces there (not dropped): "Eunice M Ulloa" must
	// still find "Eunice M. Ulloa" — collapsing "M." to "M " keeps the token
	// boundary intact instead of fusing "M" into "MUlloa".
	// Street suffixes are folded to their abbreviation here rather than at the
	// comparison below, so the corpus is walked once instead of once per
	// candidate and the two checks already written ground either spelling.
	const corpusSpaced = canonSuffix(
		collapseWhitespace(inputCorpus.replace(/\./g, " ")).toLowerCase(),
	);
	const corpusCollapsed = canonSuffix(
		collapseWhitespace(
			inputCorpus
				.replace(/\b([A-Za-z])\.\s*(?=[A-Za-z]\.)/g, "$1")
				.replace(/\./g, " "),
		).toLowerCase(),
	);

	// Canonical form is for corpus grounding only: the allowlist below is matched
	// on the raw spelling, as its entries are written out in full.
	const inCorpus = (value: string) => {
		const canon = canonSuffix(value);
		return (
			containsPhrase(corpusSpaced, canon) ||
			containsPhrase(corpusCollapsed, canon)
		);
	};

	const sequences = findNameSequences(scanText);
	let checked = 0;
	let failed = 0;
	for (const m of scanText.matchAll(ITEM_CODE_RE)) {
		checked++;
		if (inCorpus(m[0].toLowerCase())) continue;
		failed++;
		failures.push({
			gate: "proper_names",
			detail: `item code "${m[0]}" does not appear in the input corpus`,
			excerpt: contextAround(scanText, {
				start: m.index,
				end: m.index + m[0].length,
			}),
		});
	}
	for (const seq of sequences) {
		const rawTokens = seq.phrase.split(" ");
		const stripped = stripTitleAndLead(rawTokens, seq.sentenceInitial);
		if (stripped === null) continue; // fully exempt (sentence-initial common word, or bare title)

		const candidate = collapseWhitespace(stripped.join(" "));
		const candidateLower = candidate.toLowerCase();
		checked++;
		if (BUILTIN_ALLOWLIST_SET.has(candidateLower)) continue;
		// A run that spells out one date names nothing new. Sources write
		// "Monday, August 24" and a draft writes "Monday August 24th": the
		// comma is what stops the fused candidate grounding below, and six of
		// these held the W35 episode. Deliberately calendar words and not the
		// whole allowlist — "Georgia" and "Washington" are both allowlisted
		// states, and a per-token allowlist rule would exempt the invented
		// "Mayor Georgia Washington". "Chino Hills High School" still fails
		// too, which keeps a jurisdiction swap catchable.
		// (A single allowlisted token already exited on the check above.)
		if (isDateRun(stripped)) continue;
		// A name with a date word hanging off the end: "at the Waterwise
		// Community Center Saturday at 9 AM" fuses venue and weekday into one
		// candidate the corpus cannot contain, though it carries the venue.
		// Only the trailing date words come off, so what is left is still
		// judged — "Fabricated Hall Saturday" fails on "Fabricated Hall".
		if (inCorpus(candidateLower)) continue;
		// A name with a date word hanging off the end: "at the Waterwise
		// Community Center Saturday at 9 AM" fuses venue and weekday into one
		// candidate the corpus cannot contain, though it carries the venue.
		// Only the trailing date words come off, so what is left is still
		// judged — "Fabricated Hall Saturday" fails on "Fabricated Hall".
		const withoutTrailingDate = stripTrailingDateWords(stripped);
		if (withoutTrailingDate) {
			const shorter = collapseWhitespace(
				withoutTrailingDate.join(" "),
			).toLowerCase();
			// Corpus grounding only, never the allowlist: month names double as
			// first names, so allowing the allowlist here would strip "May" off
			// the invented "Mayor April May" and wave it through on "April".
			if (inCorpus(shorter)) continue;
		}
		// A case number spoken after what it numbers. The record brackets one of the
		// two: "General Plan Amendment (PL26-0014)", "PL25-0022 (Site Approval)".
		// Matched as a pair, or a real label would pass on another case's number.
		const last = stripped[stripped.length - 1].toLowerCase();
		if (stripped.length > 1 && /\d/.test(last)) {
			const label = canonSuffix(stripped.slice(0, -1).join(" ").toLowerCase());
			if (
				[`${label} (${last})`, `${last} (${label})`].some((pair) =>
					corpusSpaced
						.split(pair)
						.slice(0, -1)
						// "Residential" is not a match inside "Non-Residential".
						.some((before) => !/[a-z0-9-]$/.test(before)),
				)
			)
				continue;
		}

		failed++;
		failures.push({
			gate: "proper_names",
			detail: `name "${candidate}" does not appear in the input corpus`,
			excerpt: contextAround(scanText, seq),
		});
	}

	return { failures, stats: { namesChecked: checked, namesFailed: failed } };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export function validateDraft(input: GateInput): GateReport {
	const blocks = parseBlocks(input.bodyMd).filter(
		(b) => !(b.kind === "paragraph" && input.isFactFree?.(b.raw)),
	);

	const citations = runCitationsGate(blocks, input.allowedUrls);

	// Numeric and name gates deliberately EXCLUDE headings (template/title-case
	// text, often programmatically constructed rather than free LLM prose —
	// see report) and 'list-pure-link' items (by construction, per
	// PURE_LINK_ITEM_RE, these contain nothing but a citation link — a UI
	// label like "Full agenda packet", not a claim), as well as hr/footer
	// blocks. They run on paragraph and fact-bearing list content, with links
	// reduced to their visible text so URL path segments never masquerade as
	// facts, but link TEXT in that prose stays scanned — a claim cannot dodge
	// the gates just by living inside `[...]`.
	const scanBlocks = blocks.filter(
		(b) => b.kind === "paragraph" || b.kind === "list-fact",
	);
	const scanText = scanBlocks.map((b) => stripLinksToText(b.raw)).join("\n");

	const numeric = runNumericGate(scanText, input.inputCorpus);
	const names = runProperNamesGate(scanText, input.inputCorpus);

	// Astro renders raw HTML in markdown unsanitised, so a tag in a draft body
	// would reach the public site as live markup. Tier A escapes at the
	// template (mdEscape); this is the equivalent boundary for LLM output.
	// "<" followed by a letter, "/", "!" or "?" is what opens a tag; a bare
	// "< 40" comparison does not match.
	const markup = HTML_TAG_RE.exec(input.bodyMd);
	const markupFailures: GateFailure[] = markup
		? [
				{
					gate: "markup",
					detail: "body contains an HTML tag",
					excerpt: input.bodyMd.slice(markup.index, markup.index + 40),
				},
			]
		: [];

	const failures = [
		...citations.failures,
		...numeric.failures,
		...names.failures,
		...markupFailures,
	];
	const stats: Record<string, number> = {
		...citations.stats,
		...numeric.stats,
		...names.stats,
	};

	return { pass: failures.length === 0, failures, stats };
}
