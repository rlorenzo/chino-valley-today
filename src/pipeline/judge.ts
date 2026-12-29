// Gate 2: LLM judge on a different model FAMILY than the generator
// (uncorrelated failure modes). Returns a structured verdict; any flag or
// faithfulness failure routes the draft to held/.
import { type ChatResult, chat, parseJsonResponse } from "../llm/client.ts";
import type { MeetingBundle } from "./bundle.ts";
import { renderBundleForPrompt } from "./bundle.ts";

// The judge gets all agenda items and votes, but only the transcript segments
// the draft actually cites (±JUDGE_CONTEXT neighbors for context) — a 397B judge over the
// full transcript is slow and expensive without adding rigor: uncited claims
// fail Gate 1 before the judge ever runs, so every claim it must verify
// already points at a specific source.
// Transcript segments are ~5-second caption fragments, each with its own URL.
// A draft sentence summarizing a minute of discussion cites one fragment, so a
// ±1 window (about 15 seconds) left the judge unable to find claims the source
// does support: every Chino Hills 2026-10-13 recap failed on it (bake-off,
// 2026-11-01). 15 each side is about a minute and a half either way.
const JUDGE_CONTEXT = 15;

function bundleForJudge(bundle: MeetingBundle, draftMd: string): MeetingBundle {
	const cited = new Set<string>();
	for (const m of draftMd.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g))
		cited.add(m[1]);
	const keep = new Set<number>();
	bundle.transcriptSegments.forEach((seg, i) => {
		if (cited.has(seg.sourceUrl)) {
			for (let k = i - JUDGE_CONTEXT; k <= i + JUDGE_CONTEXT; k++) keep.add(k);
		}
	});
	const transcriptSegments = bundle.transcriptSegments.filter((_, i) =>
		keep.has(i),
	);
	return { ...bundle, transcriptSegments };
}

export interface JudgeVerdict {
	overall: "pass" | "fail";
	faithfulness_score: number; // 0..1
	claims: Array<{
		text: string;
		verdict: "supported" | "unsupported" | "distorted";
		source_url?: string;
		reason?: string;
	}>;
	flags: {
		allegation: boolean;
		crime: boolean;
		private_individual: boolean;
		minor: boolean;
		personnel: boolean;
		characterization: boolean;
		legal_matter: boolean;
	};
	reasons: string[];
	judged_by?: string;
}

export function anyContentFlag(v: JudgeVerdict): boolean {
	return Object.values(v.flags).some(Boolean);
}

// Flags that force Tier C (human always, judge cannot override the hold).
export function isTierC(v: JudgeVerdict): boolean {
	return (
		v.flags.private_individual ||
		v.flags.minor ||
		v.flags.crime ||
		v.flags.personnel ||
		v.flags.legal_matter
	);
}

const JUDGE_SYSTEM = `You are a strict fact-checking judge for a local news pipeline. You receive a DRAFT article and the SOURCE MATERIALS it was generated from. Your verdict gates automatic publication; when uncertain, fail the claim.

Evaluate:
1. Faithfulness: break the draft into individual claims. For each claim decide: supported (stated in the sources, cited correctly), unsupported (not in the sources), or distorted (in the sources but meaning changed: wrong number, wrong attribution, overstated certainty, garbled name). Judge EVERY claim, but list ONLY the unsupported and distorted ones in "claims" - a supported claim needs no entry. An empty "claims" array means every claim checked out.
2. Content flags (true/false each): allegation (accusations against anyone), crime (crime or law-enforcement content), private_individual (names or identifies any private person - officials acting officially do not count), minor (any person under 18), personnel (public-employee discipline/hiring disputes), characterization (opinion, motive, tone, or "sides" beyond quoted words), legal_matter (litigation, claims, settlements).

Return ONLY a JSON object:
{"overall":"pass"|"fail","faithfulness_score":0.0-1.0,"claims":[{"text":"...","verdict":"unsupported"|"distorted","source_url":"...","reason":"..."}],"flags":{"allegation":false,"crime":false,"private_individual":false,"minor":false,"personnel":false,"characterization":false,"legal_matter":false},"reasons":["..."]}

overall = "fail" if ANY claim is unsupported or distorted, or faithfulness_score < 0.9.`;

export async function judgeDraft(
	draftMd: string,
	bundle: MeetingBundle,
	// Extra rules for one kind of draft, appended to the shared prompt.
	guidance = "",
): Promise<JudgeVerdict> {
	const messages = [
		{ role: "system" as const, content: JUDGE_SYSTEM + guidance },
		{
			role: "user" as const,
			content: `SOURCE MATERIALS:\n\n${renderBundleForPrompt(bundleForJudge(bundle, draftMd))}\n\n---\n\nDRAFT:\n\n${draftMd}`,
		},
	];
	// maxTokens is load-bearing again (client.ts stopped dropping it on
	// 2026-09-14): every judge model DO serves is a reasoning model, so an
	// uncapped verdict can generate until the client timeout. timeoutMs is
	// sized so two attempts and their backoff fit inside one chat() budget
	// rather than overrunning the systemd unit.
	const opts = {
		jsonObject: true,
		maxTokens: 8192,
		timeoutMs: 120_000,
		reasoningEffort: "low" as const,
	};
	let res: ChatResult;
	try {
		res = await chat("judge", messages, opts);
	} catch (err) {
		console.log(
			`Primary judge unavailable (${err instanceof Error ? err.message.slice(0, 120) : err}); using backup judge.`,
		);
		res = await chat("judge_backup", messages, opts);
	}
	const v = parseJsonResponse<JudgeVerdict>(res.content);
	v.judged_by = res.model;
	// Defensive normalization — a malformed verdict must fail closed, not open.
	if (v.overall !== "pass" && v.overall !== "fail") v.overall = "fail";
	if (
		typeof v.faithfulness_score !== "number" ||
		Number.isNaN(v.faithfulness_score)
	)
		v.faithfulness_score = 0;
	v.claims ??= [];
	v.reasons ??= [];
	v.flags = {
		allegation: !!v.flags?.allegation,
		crime: !!v.flags?.crime,
		private_individual: !!v.flags?.private_individual,
		minor: !!v.flags?.minor,
		personnel: !!v.flags?.personnel,
		characterization: !!v.flags?.characterization,
		legal_matter: !!v.flags?.legal_matter,
	};
	return v;
}
