import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ROOT } from "../store.ts";
import {
	chapterTimes,
	chunkSection,
	decideRetry,
	parseTranscript,
	publishEpisodeAudio,
	type Speaker,
	speakTallies,
	type Turn,
} from "./audio.ts";

describe("parseTranscript", () => {
	test("parses sections and turns, stripping links and collapsing whitespace", () => {
		const md = `## Opening

**Maya:** Good morning,   Chino Valley. [source](https://example.com/a)
**Dan:** Big week ahead. [agenda](https://example.com/b) [also this](https://example.com/c)

## Sign-off

**Maya:** See you next week.
`;
		const sections = parseTranscript(md);
		assert.equal(sections.length, 2);
		assert.equal(sections[0].title, "Opening");
		assert.deepEqual(
			sections[0].turns.map(({ speaker, text }) => ({ speaker, text })),
			[
				{ speaker: "Maya", text: "Good morning, Chino Valley." },
				{ speaker: "Dan", text: "Big week ahead." },
			],
		);
		assert.equal(sections[1].title, "Sign-off");
		assert.deepEqual(
			sections[1].turns.map((t) => t.text),
			["See you next week."],
		);
	});

	test("directs each kind of turn, and keeps fixed and sensitive ones neutral", () => {
		const link = "[source](https://example.com/a)";
		const [opening, week] = parseTranscript(
			[
				"## Opening",
				"**Maya:** I'm Maya.",
				"## Last week",
				`**Dan:** The meeting ran nine minutes. ${link}`,
				"**Maya:** That's barely time to sit down.",
				`**Dan:** The board approved the budget. ${link}`,
				"**Maya:** Was it close?",
				`**Dan:** It was 5-0. ${link}`,
				"**Maya:** And the closed session?",
				`**Dan:** In closed session, the board upheld two expulsions. ${link}`,
			].join("\n"),
		);
		const neutral = opening.turns[0].style;
		const [fact, reaction, fact2, question, fact3, beside, sensitive] =
			week.turns.map((t) => t.style);
		assert.equal(new Set([neutral, fact, reaction, question]).size, 4);
		assert.deepEqual([fact2, fact3], [fact, fact]);
		assert.deepEqual([beside, sensitive], [neutral, neutral]);
	});

	test("stays neutral across a chapter break", () => {
		const link = "[source](https://example.com/a)";
		const [last, ahead] = parseTranscript(
			[
				"## Last week",
				`**Maya:** The board upheld two expulsions. ${link}`,
				"## Week ahead",
				"**Dan:** What's coming up?",
				`**Maya:** A concert. ${link}`,
			].join("\n"),
		);
		assert.equal(ahead.turns[0].style, last.turns[0].style);
		assert.notEqual(ahead.turns[1].style, last.turns[0].style);
	});

	test("ignores blank lines", () => {
		const sections = parseTranscript("## Opening\n\n\n**Maya:** hi\n\n");
		assert.equal(sections[0].turns.length, 1);
	});

	test("throws on a non-blank line that is neither a heading nor a turn", () => {
		assert.throws(
			() => parseTranscript("## Opening\nsome stray narration\n"),
			/unrecognized transcript line/,
		);
	});

	test("throws on a turn before any section heading", () => {
		assert.throws(
			() => parseTranscript("**Maya:** hi\n"),
			/turn before any section heading/,
		);
	});
});

describe("speakTallies", () => {
	test("spells out votes and scores", () => {
		assert.equal(speakTallies("Clerk was 5-0."), "Clerk was five to zero.");
		assert.equal(speakTallies("It was 5\u20110."), "It was five to zero.");
		assert.equal(
			speakTallies("It was 5-0: no one objected. It passed 4-1–barely."),
			"It was five to zero: no one objected. It passed four to one–barely.",
		);
		assert.equal(
			speakTallies("It passed 4–1, and Chino won 10-7."),
			"It passed four to one, and Chino won ten to seven.",
		);
	});

	test("leaves other hyphenated numbers alone", () => {
		for (const text of [
			"Call 9-1-1 or 909-555-0100.",
			"The 24-25 school year.",
			"Closed from 8:05–9:10 AM.",
			"Mix 1/2-3/4 cup.",
			"A 2\u20111\u20442 acre site.",
			"Call 9–1–1 by 10–08–2026.",
			"Case 05-01.",
			"Case PL26-0014, on 2026-09-08.",
			"A TBM-3E, a 9.5-acre site, a 12-year-old.",
		])
			assert.equal(speakTallies(text), text);
	});

	test("applies to what the voices read", () => {
		const [week] = parseTranscript(
			"## Last week\n**Dan:** Clerk was 5-0. [source](https://example.com/a)",
		);
		assert.equal(week.turns[0].text, "Clerk was five to zero.");
	});
});

describe("chunkSection", () => {
	const turn = (speaker: Speaker, text: string): Turn => ({
		speaker,
		text,
		style: "",
	});

	test("keeps everything in one chunk under the limit", () => {
		const turns = [turn("Maya", "short"), turn("Dan", "also short")];
		assert.deepEqual(chunkSection(turns, 100), [turns]);
	});

	test("splits at a turn boundary once the limit is exceeded", () => {
		const turns = [
			turn("Maya", "a".repeat(20)),
			turn("Dan", "b".repeat(20)),
			turn("Maya", "c".repeat(20)),
		];
		assert.deepEqual(
			chunkSection(turns, 30),
			turns.map((t) => [t]),
		);
	});

	test("never splits mid-turn even if a single turn exceeds maxChars", () => {
		const turns = [turn("Maya", "x".repeat(50))];
		assert.deepEqual(chunkSection(turns, 10), [turns]);
	});

	test("respects the default 3,500 char limit", () => {
		const turns = [turn("Maya", "a".repeat(3500)), turn("Dan", "b")];
		assert.equal(chunkSection(turns).length, 2);
	});
});

describe("decideRetry", () => {
	test("switches to backup on a per-day quota error when one is available and unused", () => {
		assert.equal(
			decideRetry({
				status: 429,
				body: "quota exceeded: GenerateContentPerDayPerProjectPerModel-FreeTier",
				attempt: 1,
				hasBackup: true,
				onBackup: false,
			}),
			"switch",
		);
	});

	test("throws on a per-day quota error with no backup left", () => {
		assert.equal(
			decideRetry({
				status: 429,
				body: "PerDay quota",
				attempt: 1,
				hasBackup: false,
				onBackup: false,
			}),
			"throw",
		);
	});

	test("throws on a per-day quota error when already on backup", () => {
		assert.equal(
			decideRetry({
				status: 429,
				body: "PerDay quota",
				attempt: 1,
				hasBackup: true,
				onBackup: true,
			}),
			"throw",
		);
	});

	test("retries a non-daily transient error up to 6 attempts", () => {
		assert.equal(
			decideRetry({
				status: 503,
				body: "overloaded",
				attempt: 6,
				hasBackup: false,
				onBackup: false,
			}),
			"retry",
		);
	});

	test("throws past 6 attempts on a non-daily error", () => {
		assert.equal(
			decideRetry({
				status: 503,
				body: "overloaded",
				attempt: 7,
				hasBackup: false,
				onBackup: false,
			}),
			"throw",
		);
	});

	test("throws immediately on a non-retryable status", () => {
		assert.equal(
			decideRetry({
				status: 400,
				body: "bad request",
				attempt: 1,
				hasBackup: true,
				onBackup: false,
			}),
			"throw",
		);
	});
});

describe("chapterTimes", () => {
	test("derives start/end seconds from cumulative PCM byte counts", () => {
		// 24000 samples/sec * 2 bytes/sample = 48000 bytes/sec
		const chapters = chapterTimes([
			{ title: "Opening", bytes: 48000 * 10 },
			{ title: "Last week", bytes: 48000 * 20 },
		]);
		assert.equal(chapters[0].startSec, 0);
		assert.equal(chapters[0].endSec, 10);
		assert.equal(chapters[1].startSec, 10);
		assert.equal(chapters[1].endSec, 30);
	});

	test("empty sections produce a zero-length chapter without shifting later ones", () => {
		const chapters = chapterTimes([
			{ title: "Empty", bytes: 0 },
			{ title: "Next", bytes: 48000 * 5 },
		]);
		assert.equal(chapters[0].startSec, 0);
		assert.equal(chapters[0].endSec, 0);
		assert.equal(chapters[1].startSec, 0);
		assert.equal(chapters[1].endSec, 5);
	});
});

describe("publishEpisodeAudio", () => {
	// The render writes into data/podcast-cache; only this promotes those files
	// into site/public/audio, which every astro build copies into the release.
	// If a rejection mid-render skips the promote, nothing is publicly reachable.
	const slug = `test-promote-${process.pid}`;
	const cache = join(ROOT, "data", "podcast-cache");
	const publicDir = join(ROOT, "site", "public", "audio");
	const publicFiles = [
		join(publicDir, `${slug}.mp3`),
		join(publicDir, `${slug}.chapters.json`),
	];

	test("promotes the MP3 and its chapters sidecar, and only then", () => {
		mkdirSync(cache, { recursive: true });
		writeFileSync(join(cache, `${slug}.mp3`), "mp3");
		writeFileSync(join(cache, `${slug}.chapters.json`), "{}");
		try {
			for (const f of publicFiles) assert.equal(existsSync(f), false);
			publishEpisodeAudio(slug);
			for (const f of publicFiles) assert.equal(existsSync(f), true);
		} finally {
			for (const f of [
				...publicFiles,
				join(cache, `${slug}.mp3`),
				join(cache, `${slug}.chapters.json`),
			])
				rmSync(f, { force: true });
		}
	});

	test("refuses to publish audio that was never rendered", () => {
		// Loud failure beats a published post pointing at a dead /audio URL.
		assert.throws(() => publishEpisodeAudio(`${slug}-missing`), {
			code: "ENOENT",
		});
	});
});
