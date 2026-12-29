// The weekly podcast's script layer: the fixed intro/outro, the synthesis
// input the generator sees, and the deterministic format checks that decide
// whether what came back is a transcript at all.
//
// The transcript contract is shared with the audio renderer and the site, so
// every rule it states is enforced here rather than merely requested in the
// prompt: a two-host read-aloud script has a shape the gates cannot see (the
// citation validator is happy with a monologue), and an episode is not
// something a reader can skim past a defect in.
import { createHash } from "node:crypto";
import { type GateFailure, ungroundedMonthDays } from "../gates/validators.ts";
import type { BundleItem, MeetingBundle } from "../pipeline/bundle.ts";
import { isoWeekOf, localMeetingDate } from "../tiera/util.ts";
import type { PodcastEvent, PodcastInputs, PodcastPost } from "./inputs.ts";

const SHOW_TITLE = "Chino Valley Today, the Week in Review";
const HOSTS = ["Maya", "Dan"] as const;
type Host = (typeof HOSTS)[number];

/** The two GENERATED sections, in the only order they may appear. */
const SECTIONS = ["Last week", "Week ahead"] as const;

/**
 * The episode's first section, which the model does not write. It used to be
 * "Cold open" and to carry two or three generated turns teasing the stories
 * below, and both were wrong. The name described a radio device the show does
 * not use, and the turns restated "Last week" in slightly different words a
 * few seconds before the listener heard it again — W39 opened with the two
 * facts it then repeated verbatim. What belongs here is the show saying what
 * it is, which is fixed text, so the section is now fixed text entirely.
 */
const OPENING = "Opening";

/**
 * A turn: one paragraph, one host, at most one citation. Deliberately strict — the
 * audio renderer splits the episode on exactly this shape, so a turn it cannot
 * parse is a turn nobody voices.
 */
const TURN_RE = /^\*\*(Maya|Dan):\*\* (.+)$/;
const HEADING_RE = /^##\s+(.+)$/;
const MD_LINK_RE = /\[[^\]]*\]\(([^)\s]*)\)/g;

/**
 * Not generated. The show says what it is, in the same words, every week —
 * that it is produced automatically and that the voices are synthetic. A
 * disclosure the model could rephrase is a disclosure that can drift.
 *
 * `{{date}}` is the episode Monday; see introTurns().
 */
const INTRO_TEMPLATE = `**Maya:** Good morning, and welcome to Chino Valley Today, the Week in Review. I'm Maya.

**Dan:** And I'm Dan. This show is produced automatically from posts published on Chino Valley Today, and we are synthetic voices. It's {{date}}.`;

// The two sign-off sentences, named because they are spoken by different hosts
// depending on whether the crisis line pushed the rotation along. Written once:
// they are disclosure text, and a reworded copy that only half the episodes use
// is a disclosure that has already drifted.
const SIGN_OFF_CREDIT =
	"That's the week. Every story in this episode links to its primary source at chinovalley.today.";
const SIGN_OFF_DISCLAIMER =
	"This show is generated automatically and is not a substitute for official minutes or notices. Thanks for listening.";

/** Not generated either, and for the same reason. */
const OUTRO = `## Sign-off

**Maya:** ${SIGN_OFF_CREDIT}

**Dan:** ${SIGN_OFF_DISCLAIMER}`;

/**
 * Spoken before the sign-off when the episode touches suicide, self-harm or a
 * mental-health crisis. Fixed text, for the reason the disclosure is: a
 * resource the model could rephrase is a resource that can drift, and the one
 * number here has to be right.
 *
 * It is a line the show adds, not a fact from a source — which is why it is
 * added AFTER the gates, at compose time, and why its words are seeded into the
 * bundle corpus so an episode quoting it back cannot fail its own boilerplate.
 */
const CRISIS_LINE =
	"**Maya:** If you or someone you know is struggling, the 988 Suicide and Crisis Lifeline is available around the clock. Call or text 988.";

/**
 * Deliberately narrow. These words in a week-ahead listing or a story mean the
 * episode has raised the subject, whatever else the turn says; a broad mental
 * health sweep would fire on a wellness fair and make the line routine, which
 * is how a resource stops being heard.
 */
const CRISIS_RE =
	/\b(suicid\w*|self[- ]harm|crisis line|mental[- ]health crisis)\b/i;

/**
 * The sign-off, with the crisis line ahead of it when the draft raised the
 * subject. Written out as a whole second literal rather than spliced into the
 * first: the hosts must still alternate across the seam, so adding a turn
 * flips who speaks the two after it, and a literal shows that at a glance
 * where a string substitution would hide it.
 */
const OUTRO_WITH_CRISIS = `## Sign-off

${CRISIS_LINE}

**Dan:** ${SIGN_OFF_CREDIT}

**Maya:** ${SIGN_OFF_DISCLAIMER}`;

// Tested against the SPOKEN words only: parseTurns has already dropped the
// citations, so a link to a suicide-prevention page does not by itself put the
// line in an episode that never says the word out loud.
function signOff(draft: string): string {
	const spoken = parseTurns(draft)
		.map((t) => t.text)
		.join(" ");
	return CRISIS_RE.test(spoken) ? OUTRO_WITH_CRISIS : OUTRO;
}

/** "Monday, September 7, 2026" — the episode date as the intro speaks it. */
function episodeDateLabel(monday: Date): string {
	return new Intl.DateTimeFormat("en-US", {
		timeZone: "America/Los_Angeles",
		weekday: "long",
		month: "long",
		day: "numeric",
		year: "numeric",
	}).format(monday);
}

function introTurns(monday: Date): string {
	return INTRO_TEMPLATE.replace("{{date}}", episodeDateLabel(monday));
}

/**
 * The publishable transcript: the fixed opening, then the generated draft, then
 * the fixed sign-off, plus the crisis line when the episode has earned one.
 */
export function composeTranscript(draftMd: string, monday: Date): string {
	const draft = draftMd.trim();
	// Idempotent, because one failure path re-composes its own output: a post
	// held after the transcript was already filed (the audio promote threw)
	// resumes from the composed body on disk, and composing that again would
	// speak the opening and the sign-off twice.
	if (draft.endsWith(OUTRO) || draft.endsWith(OUTRO_WITH_CRISIS)) {
		return `${draft}\n`;
	}
	if (!draft.startsWith(`## ${SECTIONS[0]}`)) {
		throw new Error(`draft does not open on "## ${SECTIONS[0]}"`);
	}
	return `## ${OPENING}\n\n${introTurns(monday)}\n\n${draft}\n\n${signOff(draft)}\n`;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface PodcastTurn {
	section: string;
	host: Host;
	text: string;
	urls: string[];
}

/**
 * A turn's spoken words: what a listener hears, with the citation removed.
 *
 * Accepts a whole turn line or just the part after the host label, because the
 * checks below read one and the audio renderer reads the other.
 */
export function spokenText(turnRaw: string): string {
	return turnRaw
		.replace(/^\*\*(?:Maya|Dan):\*\*\s*/, "")
		.replace(MD_LINK_RE, "")
		.replace(/\s+/g, " ")
		.trim();
}

export function parseTurns(md: string): PodcastTurn[] {
	const turns: PodcastTurn[] = [];
	let section = "";
	for (const raw of md.split("\n")) {
		const line = raw.trim();
		const heading = HEADING_RE.exec(line);
		if (heading) {
			section = heading[1].trim();
			continue;
		}
		const turn = TURN_RE.exec(line);
		if (!turn) continue;
		turns.push({
			section,
			host: turn[1] as Host,
			text: spokenText(turn[2]),
			urls: [...turn[2].matchAll(MD_LINK_RE)].map((m) => m[1]),
		});
	}
	return turns;
}

function wordCount(s: string): number {
	return s.split(/\s+/).filter(Boolean).length;
}

const BANTER_MAX_WORDS = 20;
const QUANTITY_RE =
	/\d|\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|twice|dozen|hundred|thousand|million|billion|percent|half|double|triple)s?\b/i;
/** A statement about a thing ("The library is closed"), which needs a source. */
const CLAIM_RE =
	/^(?:(?:and|but|so|well|okay|yes|no),?\s+)?(?:the|an?|their|its|his|her|all|every|some|most|there)\s(?:.*\s)?(?:is|are|was|were|has|have|had|will|\w+ed)\b/i;

/**
 * Subjects nobody jokes about. A reaction may not follow one of these turns,
 * and the renderer reads them, and the lines beside them, in a neutral voice.
 */
export const SENSITIVE_RE =
	/\b(?:closed[- ]session|expulsions?|expelled|lawsuits?|litigation|legal|arrest\w*|charged|felony|suspects?|murder\w*|homicides?|manslaughter|rap(?:e[ds]?|ist)|sexual\w*|robber\w*|robbed|burglar\w*|kidnap\w*|shooting|shot|stabb\w+|kill\w*|died|deaths?|dead|fatal\w*|drown\w*|injur\w+|victims?|assault\w*|abuse\w*|(?:went|gone|reported) missing|missing (?:[\w-]+ )?(?:persons?|people|child|children|teens?|girl|boy|man|woman|student|juvenile)|self-harm|collision|crash\w*|overdose\w*|suicid\w*|transgender|immigration|homeless\w*)\b/i;

/**
 * Why an uncited turn is not banter, or null when it is. Banter is a short
 * question or reaction that states nothing about the world, which is the only
 * thing that lets it go without a source.
 *
 * ponytail: patterns, not a parser. A name that opens a sentence looks like any
 * other first word, "one" is as often a pronoun as a count ("For one book?"),
 * and "Crime is up" has no article to catch. Those are left to the judge.
 */
function banterProblem(text: string): string | null {
	if (wordCount(text) > BANTER_MAX_WORDS)
		return `runs over ${BANTER_MAX_WORDS} words`;
	if (QUANTITY_RE.test(text)) return "contains a number or quantity";
	if (/[^.!?\s"]\s+"?(?!I\b)\p{Lu}/u.test(text)) return "contains a name";
	const said = statements(text);
	const claim =
		PAST_MEETING_RE.exec(said.join(" "))?.[0] ??
		said.find((s) => CLAIM_RE.test(s));
	return claim ? `says "${claim}", which is a claim` : null;
}

/** The sentences of a turn that are not questions. */
function statements(text: string): string[] {
	return text.split(/(?<=[.!?])\s+/).filter((s) => !s.endsWith("?"));
}

/** Whether a draft paragraph is an uncited question or reaction. */
export function isBanter(line: string): boolean {
	const turn = TURN_RE.exec(line.trim());
	return (
		turn !== null &&
		!/\]\(|https?:/.test(turn[2]) &&
		banterProblem(turn[2]) === null
	);
}

// Spoken length. The gate below enforces the hard bounds; the prompt and the
// repair guidance quote the same numbers, so they are written once here and
// interpolated rather than restated in prose that can drift from the check.
// The target is soft in the prompt: a reasoning generator told to hit a target
// the sources cannot fill keeps redrafting until it runs out of tokens.
export const WORDS_MIN = 600;
const WORDS_MAX = 1300;
const WORDS_TARGET_MIN = 900;
const WORDS_TARGET_MAX = 1100;

/**
 * Past-tense verbs that assert a meeting HAPPENED. A preview says one is
 * scheduled and carries no record that it took place, so a turn citing a
 * preview may not use these: the W39 draft said the Board of Education "held a
 * regular meeting" and "met in a regular session" on the strength of a preview
 * alone, and Gate 2's judge passed it at 0.93 faithfulness.
 *
 * Deterministic rather than another line in the prompt, which already says
 * "attribute rather than assert" and was ignored. Future and conditional forms
 * are untouched — "is scheduled to meet", "will consider" — because those are
 * what a preview turn is SUPPOSED to say. The lookbehinds carve out the future
 * PASSIVE, where the same participle is the correct word: "is scheduled to be
 * held", "will be discussed", and with one adverb in between, "will be formally
 * discussed". "been" is deliberately not exempt — "has been approved" asserts
 * the thing happened.
 *
 * ponytail: one intervening adverb, not an arbitrary run of them. "will be
 * quite formally discussed" still trips; widen the lookbehind if a draft ever
 * writes one.
 */
const PAST_MEETING_RE =
	/(?<!\bto )(?<!\bbe )(?<!\bto \w+ly )(?<!\bbe \w+ly )\b(met|held|convened|voted|approved|adopted|rejected|denied|passed|heard|discussed|decided|awarded|ratified)\b/i;

/**
 * Public meetings the week-ahead section may not leave out. Matched on the
 * body's name, not on "meeting": a winter-sports parent meeting is the writer's
 * to pick or drop. A cancelled meeting is not required either.
 */
const PUBLIC_MEETING_RE =
	/\b(?:city council|commission|committee|board of (?:education|directors))\b/i;

function requiredMeetings(events: PodcastEvent[]): PodcastEvent[] {
	return events.filter(
		(e) => PUBLIC_MEETING_RE.test(e.title) && !/\bcancell?ed\b/i.test(e.title),
	);
}

/** The words that tell one meeting from another: "audit", "facilities". */
function meetingWords(title: string): string[] {
	return (title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
		(w) => !/^(?:and|of|the|regular|special|meeting)$/.test(w),
	);
}

/**
 * Required meetings no "Week ahead" turn covers. The citation settles it when
 * the URL is the meeting's own. A calendar row with no link of its own carries
 * the site's homepage instead, so there each meeting needs a separate turn that
 * also names it.
 *
 * ponytail: by name only, so two turns about one session pass for two sessions
 * at a shared URL. No meeting scraped so far shares one; compare dates and times
 * if that changes.
 */
function uncoveredMeetings(
	turns: PodcastTurn[],
	events: PodcastEvent[],
): PodcastEvent[] {
	const free = new Set(turns.filter((t) => t.section === "Week ahead"));
	return requiredMeetings(events).filter((e) => {
		const shared = events.filter((o) => o.url === e.url).length > 1;
		const turn = [...free].find((t) => {
			if (!t.urls.includes(e.url)) return false;
			const spoken = new Set(meetingWords(t.text));
			return !shared || meetingWords(e.title).every((w) => spoken.has(w));
		});
		if (turn) free.delete(turn);
		return !turn;
	});
}

/**
 * Format checks Gate 1 has no way to express, merged into its report by
 * gate-run's `extraChecks`. Every failure is `markup`: each one says the draft
 * is not shaped like a transcript, which is the gate the validators use for
 * structural defects.
 */
export function podcastChecks(
	draftMd: string,
	// Scales with the week's material. A week carrying one story and ten
	// listings cannot reach WORDS_MIN without padding, and padding is how
	// unsourced detail arrives. run.ts owns that decision.
	minWords = WORDS_MIN,
	// The cited URLs that are PREVIEWS. Empty when the caller has no post types
	// to hand, which only disables the check below.
	previewUrls: ReadonlySet<string> = new Set(),
	// The week's calendar, for the public meetings the script has to name.
	events: PodcastEvent[] = [],
	// The source text, for spoken dates. Empty disables that check.
	corpus = "",
): GateFailure[] {
	const failures: GateFailure[] = [];
	const headings: string[] = [];
	const strays: string[] = [];
	for (const raw of draftMd.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const heading = HEADING_RE.exec(line);
		if (heading) {
			headings.push(heading[1].trim());
			continue;
		}
		if (!TURN_RE.test(line)) strays.push(line);
	}
	// Capped: a draft in the wrong format entirely produces one of these per
	// line, and the repair prompt is sent every failure verbatim.
	for (const line of strays.slice(0, 5)) {
		failures.push({
			gate: "markup",
			detail:
				"every line must be a section heading or a host turn starting **Maya:** or **Dan:**",
			excerpt: line.slice(0, 140),
		});
	}
	if (headings.join(" | ") !== SECTIONS.join(" | ")) {
		failures.push({
			gate: "markup",
			detail: `sections must be exactly "## ${SECTIONS.join('", "## ')}" in that order; found ${
				headings.length ? headings.map((h) => `"${h}"`).join(", ") : "none"
			}`,
		});
	}

	// One citation, at the end, on every turn that is not banter. Gate 1 only
	// asks for at least one link somewhere; the renderer strips links, so a
	// citation in the middle of a sentence leaves a hole in the spoken line.
	for (const raw of draftMd.split("\n")) {
		const turn = TURN_RE.exec(raw.trim());
		if (!turn) continue;
		if (isBanter(raw)) continue;
		const links = [...turn[2].matchAll(MD_LINK_RE)];
		if (links.length === 0) {
			failures.push({
				gate: "markup",
				detail:
					`this turn has no citation and ${banterProblem(turn[2]) ?? "contains a bare URL"}; ` +
					"end it with exactly one [source](URL) citation, or cut it to a short " +
					"question or reaction that states no fact",
				excerpt: turn[2].slice(0, 140),
			});
			continue;
		}
		if (links.length !== 1 || !/\]\([^)\s]*\)$/.test(turn[2].trim())) {
			failures.push({
				gate: "markup",
				detail:
					"a turn that states a fact must end with exactly one [source](URL) citation and carry no other links",
				excerpt: turn[2].slice(0, 140),
			});
		}
	}

	const turns = parseTurns(draftMd);
	for (const [i, t] of turns.entries()) {
		if (i > 0 && turns[i - 1].host === t.host) {
			failures.push({
				gate: "markup",
				detail: `${t.host} speaks twice in a row; the hosts must alternate`,
				excerpt: t.text.slice(0, 140),
			});
		}
		if (t.urls.length > 0) continue;
		if (t.text.endsWith("?") && turns[i + 1]?.section !== t.section) {
			failures.push({
				gate: "markup",
				detail: `"## ${t.section}" ends on a question nobody answers; answer it with a cited fact or cut it`,
				excerpt: t.text.slice(0, 140),
			});
		}
		if (i === 0) continue;
		const before = turns[i - 1];
		if (before.urls.length === 0) {
			failures.push({
				gate: "markup",
				detail:
					"two uncited turns in a row; answer a question or reaction with a cited fact",
				excerpt: t.text.slice(0, 140),
			});
		} else if (
			statements(t.text).length > 0 &&
			SENSITIVE_RE.test(before.text)
		) {
			failures.push({
				gate: "markup",
				detail:
					"a reaction follows a sensitive item; go straight to the next cited fact",
				excerpt: t.text.slice(0, 140),
			});
		}
	}

	// An empty section is an empty TTS request and a zero-length chapter.
	for (const name of SECTIONS) {
		if (headings.includes(name) && !turns.some((t) => t.section === name)) {
			failures.push({
				gate: "markup",
				detail: `section "## ${name}" has no turns`,
			});
		}
	}

	// A turn citing a preview may not say the meeting happened.
	for (const t of turns) {
		if (!t.urls.some((u) => previewUrls.has(u))) continue;
		const verb = PAST_MEETING_RE.exec(t.text);
		if (!verb) continue;
		failures.push({
			gate: "markup",
			detail:
				`this turn cites a meeting PREVIEW and says "${verb[0]}" — a preview records ` +
				"that a meeting was scheduled, never that it took place or what it did. " +
				"Say what is scheduled, or drop the turn.",
			excerpt: t.text.slice(0, 140),
		});
	}

	// Gate 1 reads "September 8" as a bare 8, because it has no year.
	for (const t of corpus ? turns : []) {
		for (const date of ungroundedMonthDays(t.text, corpus)) {
			failures.push({
				gate: "numeric",
				detail: `date "${date}" does not appear in the sources`,
				excerpt: t.text.slice(0, 140),
			});
		}
	}

	for (const e of uncoveredMeetings(turns, events)) {
		failures.push({
			gate: "markup",
			detail:
				`"## Week ahead" leaves out a public meeting: ${e.title} — ${eventLine(e)}. ` +
				`Add a turn for it citing ${e.url}`,
		});
	}

	const words = turns.reduce((n, t) => n + wordCount(t.text), 0);
	if (words < minWords || words > WORDS_MAX) {
		failures.push({
			gate: "markup",
			detail: `spoken length is ${words} words; the episode must be between ${minWords} and ${WORDS_MAX}`,
		});
	}
	return failures;
}

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

function sha256(s: string): string {
	return createHash("sha256").update(s).digest("hex");
}

/** One line of fact per calendar event, and who a holiday closes. */
export function eventLine(e: PodcastEvent): string {
	const run = e.through ? `, daily through ${e.through},` : "";
	const base = `${e.date} ${e.time ?? ""}${run} ${e.venue ?? ""}`
		.replace(/\s+/g, " ")
		.trim();
	// A folded holiday closure's whole content is who is closed, and it lives in
	// `closed` rather than in the title — without it the week-ahead section can
	// name the holiday and nothing else about it.
	const closed = e.closed?.length
		? ` Closed: ${e.closed.map((c) => c.label).join(", ")}.`
		: "";
	return `${base}${closed}`;
}

/**
 * A whole-line italic note the PIPELINE wrote about its own reach — "_No agenda
 * item text is in our records for this meeting — CVUSD's agenda PDF host
 * currently blocks automated fetching (robots.txt)_" and its two siblings in
 * ../tiera/meeting-previews.ts.
 *
 * On the page that note is honest: it tells a reader why a preview is thin. Read
 * aloud it is a machine complaining about a robots.txt file to somebody in their
 * car, and the W39 draft did exactly that — "an agenda that was not available
 * for automated review due to technical restrictions". It is also not a fact
 * about Chino Valley, so it should never have been in the corpus that decides
 * what a turn may say.
 *
 * ponytail: matched on its wording rather than a sentinel the generators emit,
 * because the regex is one place and the sentinel would be three. If a fourth
 * note appears with different words, give them all a sentinel.
 */
const PIPELINE_NOTE_RE = /^_.*\bin our records\b.*_\s*$/gim;

function withoutPipelineNotes(bodyMd: string): string {
	return bodyMd
		.replace(PIPELINE_NOTE_RE, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function postItem(p: PodcastPost): BundleItem {
	const body = withoutPipelineNotes(p.bodyMd);
	return {
		title: p.title,
		body,
		sourceUrl: p.url,
		meta: { publishedAt: p.publishedAt },
		occurredAt: p.publishedAt,
		contentHash: sha256(body),
	};
}

function eventItem(e: PodcastEvent): BundleItem {
	const body = eventLine(e);
	return {
		title: e.title,
		body,
		sourceUrl: e.url,
		meta: {},
		occurredAt: e.date,
		contentHash: sha256(body),
	};
}

/**
 * The synthesis input, in the shape Gate 2's judge already knows how to read.
 * Its `allowedUrls` are the only URLs a turn may cite and its `inputCorpus` is
 * the only text a number or a name may come from — including the fixed intro
 * and outro, which the model has not been given but does sometimes echo.
 */
export function buildPodcastBundle(
	inputs: PodcastInputs,
	monday: Date,
): MeetingBundle {
	const mondayDate = localMeetingDate(monday.toISOString());
	if (!mondayDate) throw new Error(`unusable episode date: ${monday}`);
	// Posts ride as transcript segments, not agenda items: the judge renders an
	// agenda item's body cut to 500 characters, which would show it the opening
	// of each story and nothing the episode says about the rest. Segments are
	// rendered whole, and bundleForJudge keeps every one the draft cites.
	const postItems = inputs.posts.map(postItem);
	const eventItems = inputs.events.map(eventItem);
	const items = [...postItems, ...eventItems];
	const corpus = [
		SHOW_TITLE,
		...HOSTS,
		"Chino Valley Today",
		"Week in Review",
		introTurns(monday),
		OUTRO,
		OUTRO_WITH_CRISIS,
		episodeDateLabel(monday),
		...items.flatMap((i) => [i.title ?? "", i.body ?? ""]),
	];
	return {
		targetKey: `podcast:${isoWeekOf(monday)}`,
		sourceKey: "podcast",
		bodyName: "Week in Review",
		meetingDate: mondayDate,
		agendaItems: eventItems,
		votes: [],
		minutesItems: [],
		transcriptSegments: postItems,
		allowedUrls: [...new Set(items.map((i) => i.sourceUrl))],
		inputCorpus: corpus.join("\n"),
	};
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/**
 * The generator's system prompt. `minWords` is the same floor the check will
 * enforce, so a thin week is told to be short rather than told to hit the
 * full-week target and then failed for padding it.
 */
export function podcastSystem(minWords = WORDS_MIN): string {
	return `You write the script for "Chino Valley Today, the Week in Review", a weekly two-host news podcast about Chino and Chino Hills, California. Two synthetic voices, Maya and Dan, read it aloud. Your output is the script and nothing else.

TONE
Two smart, friendly colleagues who read the public record so the listener does not have to. A real conversation: curious, warm, quick. Contractions, short sentences, plain words a person can follow by ear the first time. Dry humor is welcome about ordinary things (a very short meeting, a long agenda), never about a person, a student, a crime, a loss or anything contested. Never breathless, never promotional, no opinion on whether a decision was right, no speculation about what happens next.

HOW THE CONVERSATION WORKS
- Open on a hook: the most interesting concrete fact of the week, then unpack it.
- Lead with one big story and give it room. Later stories get less. Leave out routine items (approving minutes, approving a consent calendar) rather than list everything.
- One turn, one idea. Keep most turns under 45 words, and split a dense paragraph across several turns.
- The hosts talk TO each other. One asks what a neighbor would ask and the other answers it. Both hosts do both jobs: swap who is asking when the story changes.
- Vary the exchange: a question, a surprised double-check ("Hang on. More going out than coming in?"), a dry aside, a short setup before a fact. A string of clipped prompts ("And attendance?" "And the budget?") is a form being read aloud, not a conversation.
- Answer the question that was asked, in the first words of the next turn.
- When a fact could sound alarming, the very next cited turn gives the context the source gives, such as what staff recommended. Never raise a worry and leave the context out.
- Report closed-session, legal, crime and contested items plainly, with no joke or reaction after them. Do not skip them.
- No "deep dive", "let's unpack", "buckle up", "stay with us", no hype, no closing moral.

THE RHYTHM TO AIM FOR (an invented town; never reuse its facts)
**Maya:** Here's a number from the Fairhaven library: 212. That's how many people were on the waiting list for one cookbook. [source](URL)

**Dan:** For one book?

**Maya:** One book. The library board voted 4-1 to buy 30 more copies, at $18 each. [source](URL)

**Dan:** Okay, who voted against the cookbook?

**Maya:** The treasurer, who asked to wait for the spring budget. Staff said the money was already set aside. [source](URL)

**Dan:** Well, somebody's going to be popular at the potluck.

**Maya:** The parks committee had a shorter night. Called to order at 6:00 p.m., adjourned at 6:09 p.m. [source](URL)

FORMAT — follow exactly; a script that breaks any of these rules is discarded.
- Exactly two sections, in this order, spelled exactly:
## Last week
## Week ahead
- The episode's opening and sign-off are fixed text added after you: do not write an introduction, do not greet the listener, do not name the show or the date. Start on the first story.
- Every other line is one turn: a blank line, then a single paragraph beginning "**Maya:** " or "**Dan:** ". Nothing else may appear — no bullet lists, no bold, no italics, no stage directions, no host names anywhere but at the start of a turn.
- Maya and Dan strictly alternate: no host speaks twice in a row.
- There are two kinds of turn. A FACT turn states anything about the world and carries a citation. A BANTER turn is a question or a short reaction of at most ${BANTER_MAX_WORDS} words, with NO citation. A banter turn never contains a number, a name or a claim, and its question never assumes something the fact turns right beside it do not say ("Why did they cut it?" claims a cut). If in doubt, make it a fact turn.
- Between a quarter and half of the turns are banter, and never two in a row.
- Every fact turn ends with exactly one citation in the form [source](URL), using a URL copied character-for-character from the citable list. One fact turn, one source.
- That URL must be the source for THAT turn's own claim, not merely a URL from the right week. If a turn covers the Planning Commission, it cites the Planning Commission listing, not the City Council one; a City of Chino compost giveaway cites the City of Chino calendar, not a different agency's page for a similar event. Two things with two different sources are TWO turns — split them rather than citing one and mentioning both.
- ${
		minWords < WORDS_MIN
			? `This week is thin. Total spoken length across the two sections: at least ${minWords} words and at most ${WORDS_MAX}. Say what the sources support and stop; there is no target to reach and padding is worse than a short episode.`
			: `Total spoken length across the two sections: at least ${WORDS_MIN} words and at most ${WORDS_MAX}. Aim for ${WORDS_TARGET_MIN} to ${WORDS_TARGET_MAX} when the sources carry that much; when they do not, say what they support and stop. A shorter episode is fine; padding is not.`
	}
- Last week: the week's published stories. Week ahead: the coming week's scheduled events. Say each fact ONCE — a fact stated in one section must not be restated in the other.
- Week ahead carries AT MOST 10 events, and fewer is fine. The list you are given is already stripped of the programs that run every week, so what is left is the choice: pick the ones a listener would change their plans for, and drop the rest without mentioning them.
- Every City Council, commission, committee and board meeting on the list is REQUIRED, one turn each citing its own listing, and counts toward the 10. Only a cancelled one may be left out.
- Spread those picks across the audiences in the town rather than stacking one kind: something for families, something for kids and teens, something outdoors or about nature, something an adult on their own would go to, and the public meetings that decide things. A week ahead that is five library programs in a row has failed even when every line is true.
- Two listings of the same event — the same thing under an English and a Spanish title, or one calendar calling a game "Annual Milkcan Game" and another "Milkcan @ Chino HS" — are ONE pick. Say it once, in the words of whichever listing is clearer.

FACTS
- Use ONLY what the source material below states. If it is not there, it does not go in the script. Never add background, context, history, population figures, explanations of what a body does, or anything you happen to know about Chino Valley.
- Never add a descriptive or technical word the source does not use, even when it is the usual term for the thing. A source saying "DUI patrols" does not license "DUI saturation patrols"; a source saying "a meeting" does not license "a special meeting". This is the single easiest mistake to make, because the added word is almost always plausible.
- Some posts are a headline and a few fields with no body text at all, common for alerts. For those, say what the title says and stop. A short turn is correct; padding one out is how invented detail gets in.
- Name a body, an event or a place exactly as the source material names it. Do not add a city, an agency or any other qualifier in front of a name, even a correct one: "Parks and Recreation Commission" does not become "Chino Hills Parks and Recreation Commission".
- Describe two listings as one event only when the sources show they ARE one event — same title, same registration link, or one plainly a translation of the other. Matching time and place alone is not enough; two different programs can share a venue and a start time, so keep them separate when in doubt. Use the words the listing uses, and never infer an attribute the sources do not state — a listing written in Spanish does not say the word "Spanish".
- Write every number, time, dollar amount and vote tally EXACTLY as the source writes it: "6:00 PM", "$1.2 million", "4-1". Do not spell numbers out, do not convert them, do not round them. Say a date the way people do, "September 8", never "2026-09-08".
- Attribute rather than assert: "according to the agenda", "the sheriff's station said", "the city's notice says", "per the district's calendar". A recap of a meeting is a summary of the public record, never "the minutes".
- A motion that was made and seconded, with no result recorded, is NOT an approval. Say only that it was made. Keep closed-session actions and open-session actions apart, as the source has them.
- A PREVIEW is not a recap. A post headed "Meeting Preview" records that a meeting was SCHEDULED; it is not evidence the meeting happened, and it never says what was decided. Never write that a body met, held a meeting, voted, approved, adopted or heard anything on the strength of a preview. Say what is scheduled, in the future or in the passive: "was scheduled to meet", "the agenda lists".
- Never say a story was reported by us or anyone else, and never refer to previous episodes.

PEOPLE
- Name elected officials, senior public employees acting in their official capacity, and business principals in the context of their own license or application. Nobody else: staff below department-head level, residents, award recipients and public speakers are described by role, never by name or street. 
- Never name or identifiably describe a minor, under any circumstances, even if the source material names them. Sports items are team-level only: scores, records and schedules, never a student athlete's name.
- Never name a private individual in connection with a crime, an allegation, an arrest, or a personnel or legal matter. Describe what the agency said happened, without the person.
- On contested school-district items, report only what was decided and how members voted. No characterization of motives, tone, or sides.

Output the script only. No preamble, no title, no closing note, no explanation.`;
}

/** What the judge needs to know about a script where some turns carry no source. */
export const PODCAST_JUDGE_GUIDANCE = `

This draft is a two-host spoken script. Also apply these rules:
- A turn with no citation may only ask a question or react. If it states a fact, or its question assumes one that neither the turn before it nor the sources support, list it as unsupported. A question or mild reaction that assumes nothing is not a claim and not characterization.
- List as distorted any outcome the source does not record: a motion made and seconded, with no result given, was not "approved". List as distorted an action placed in the wrong setting, such as a closed-session action described as taken in open session.
- List as distorted a figure or event presented as a problem when the draft leaves out context from the same source that changes what it means, such as a staff finding that finances are sound.`;

/** The user message: the citable URLs, then the material, and nothing else. */
export function podcastPromptBody(inputs: PodcastInputs, monday: Date): string {
	const bundle = buildPodcastBundle(inputs, monday);
	const lines = [
		`# Chino Valley Today, the Week in Review — episode of ${episodeDateLabel(monday)}`,
		"",
		"## Citable source URLs (the ONLY URLs you may cite; copy them exactly):",
		...bundle.allowedUrls.map((u) => `- ${u}`),
		"",
		"## Stories published last week",
	];
	// Read back out of the bundle rather than off inputs.posts again: the corpus
	// is what a turn's every number and name is checked against, so the prompt
	// has to show the model the SAME text, stripped the same way. Cleaning it
	// twice is two places to forget.
	for (const item of bundle.transcriptSegments) {
		lines.push(
			"",
			`### ${item.title ?? ""}`,
			`source: ${item.sourceUrl}`,
			item.body ?? "",
		);
	}
	lines.push("", "## Week ahead events");
	if (inputs.events.length === 0) {
		lines.push("(none scheduled)");
	} else {
		for (const e of inputs.events) {
			lines.push(`- ${e.title} — ${eventLine(e)} — source: ${e.url}`);
		}
	}
	return lines.join("\n");
}

/**
 * Appended to gate-run's repair instructions, which know nothing of scripts.
 * Takes the same floor as the prompt and the check: a repair told to expand a
 * thin week back to the full-week floor is the padding the floor was lowered
 * to avoid.
 */
export function podcastRepairGuidance(minWords = WORDS_MIN): string {
	return (
		'If a failure says a line is not a host turn, rewrite that line as one paragraph beginning "**Maya:** " or "**Dan:** ", keeping the hosts alternating. ' +
		"If a failure says a turn has no citation, add the citation its fact came from, or cut the turn to a short question or reaction with no number, name or claim. Never delete a question or reaction that no failure names. " +
		'If a failure names the sections, fix the headings to exactly "## Last week", "## Week ahead" in that order — there is no opening section to write. ' +
		"If a failure says a turn cites a preview and speaks in the past tense, rewrite that turn to say only what was scheduled, or delete it. " +
		'If a failure says a public meeting is left out, add one turn for it under "## Week ahead" using only the title, date, time, place and URL the failure gives, and drop another event if that makes more than 10. ' +
		`If a failure gives a word count, cut or expand turns to land between ${minWords} and ${WORDS_MAX} spoken words without adding any fact that is not already in the draft. ` +
		(minWords < WORDS_MIN
			? "This week's material is thin and a short episode is the correct outcome: fixing an unrelated failure must never become an excuse to say more than the " +
				"sources support. "
			: `Removing a claim must never take the episode below ${WORDS_MIN} spoken words: if dropping one would, say more about the stories already in the draft — every ` +
				"listing carries a date, a time and a place that the script can state in full — rather than returning a short episode. A repair that fixes the named " +
				"failure and lands under the floor has failed. ")
	);
}
