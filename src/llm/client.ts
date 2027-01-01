// Minimal OpenAI-compatible chat client for DigitalOcean serverless inference,
// plus the Claude API for any task whose model is "anthropic/<model id>".
import Anthropic from "@anthropic-ai/sdk";
import { Agent, fetch as undiciFetch } from "undici";
import {
	apiKeyFor,
	FIXED_TEMPERATURE_MODELS,
	LLM_TASKS,
	type LlmTask,
} from "./config.ts";

// Non-streaming completions on large prompts can take minutes before the
// server sends response headers; undici's default headersTimeout (5 min)
// kills the judge call. One shared agent with generous limits.
const llmAgent = new Agent({ headersTimeout: 900_000, bodyTimeout: 900_000 });

// OpenAI-style multimodal parts; images go as data: URLs.
export type ChatContentPart =
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string | ChatContentPart[];
}

export interface ChatResult {
	content: string;
	model: string;
	usage?: { prompt_tokens?: number; completion_tokens?: number };
}

// Total wall-clock one chat() call may spend, retries and backoff included.
// Retries used to be unbounded in aggregate: the judge's 15-minute per-attempt
// timeout times four attempts is an hour, inside a systemd unit that gives the
// whole run 30 minutes. The first retry could therefore never finish — the unit
// was always SIGTERMed mid-attempt, which is how the 2026-09-14 podcast died.
// Giving up inside the window turns that into a clean, logged failure that the
// next timer firing can retry.
// ponytail: a per-CALL ceiling, not a per-run one, so a gated run's several
// calls can still outlast the unit that hosts them. repairDeadlineMs in
// ../pipeline/gate-run.ts holds that arithmetic and caps the run today. Give
// runGatedPipeline a single deadline it divides among every call if the judge
// calls ever start timing out too.
const FALLBACK_BUDGET_MS = 10 * 60_000;

// setTimeout's 32-bit ceiling, which AbortSignal.timeout inherits: above this
// Node clamps the delay to 1ms with only a warning, so an over-large budget
// would read as an instantly exhausted one.
const MAX_TIMER_MS = 2_147_483_647;

// Number("10m") is NaN, and every budget comparison against NaN is false —
// which would silently restore the unbounded retries this budget exists to
// prevent. A fractional value is worse than useless: AbortSignal.timeout(1.5)
// throws before a request is ever sent. A bad value falls back to the default
// loudly instead.
export function budgetFromEnv(): number {
	const raw = process.env.CVT_LLM_BUDGET_MS;
	if (raw === undefined) return FALLBACK_BUDGET_MS;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_TIMER_MS) {
		console.log(
			`CVT_LLM_BUDGET_MS=${raw} is not a whole number of milliseconds between 1 and ${MAX_TIMER_MS} — using ${FALLBACK_BUDGET_MS}ms`,
		);
		return FALLBACK_BUDGET_MS;
	}
	return parsed;
}

export async function chat(
	task: LlmTask,
	messages: ChatMessage[],
	opts: {
		maxTokens?: number;
		jsonObject?: boolean;
		timeoutMs?: number;
		budgetMs?: number;
		reasoningEffort?: "low" | "medium" | "high";
	} = {},
): Promise<ChatResult> {
	const cfg = LLM_TASKS[task];
	if (cfg.model.startsWith(ANTHROPIC_PREFIX))
		return chatAnthropic(task, messages, opts);
	const body: Record<string, unknown> = {
		model: cfg.model,
		messages,
		max_tokens: opts.maxTokens ?? 4096,
	};
	if (!FIXED_TEMPERATURE_MODELS.has(cfg.model))
		body.temperature = cfg.temperature;
	// Every judge model DO serves reasons before it answers, and on a long
	// draft that reasoning is most of the completion: an uncapped verdict ran
	// 15+ minutes, and capping it at 8192 tokens just truncated the JSON
	// mid-thought. "low" cut a real podcast verdict from 8192 tokens (truncated,
	// 249s) to 561 tokens (complete, 18.5s). Not universal — glm-5.2 answers
	// HTTP 400 to it — so it is opt-in per call, not a default.
	if (opts.reasoningEffort) body.reasoning_effort = opts.reasoningEffort;
	if (opts.jsonObject) {
		body.response_format = { type: "json_object" };
		// DO Gradient used to reject max_tokens combined with json_object (HTTP
		// 400, "omit max token limits for structured outputs to avoid truncated
		// JSON responses") — observed 2026-08-14 — so the cap was dropped here.
		// Re-probed 2026-09-14: glm-5.3, glm-5.2, qwen3.5-397b-a17b and kimi-k3
		// all return HTTP 200 with both set. Keeping the cap matters because
		// every judge model on the platform is now a reasoning model: without
		// it a verdict runs until the client timeout, which is what took the
		// weekly podcast down.
	}

	const perAttemptMs = opts.timeoutMs ?? 600_000;
	const budgetMs = opts.budgetMs ?? budgetFromEnv();
	const startedAt = Date.now();
	const remainingMs = () => startedAt + budgetMs - Date.now();
	// True when the backoff would leave less than a useful attempt, so we stop
	// instead of starting work that is certain to be cut short. Each attempt is
	// already capped at the remaining budget, so a retry need not fit a whole
	// perAttemptMs: requiring that made the defaults (600s timeout, 600s
	// budget) refuse every retry, including after an instant empty reply.
	const MIN_ATTEMPT_MS = 60_000;
	const outOfBudget = (backoffMs: number) =>
		remainingMs() - backoffMs < Math.min(perAttemptMs, MIN_ATTEMPT_MS);

	let attempt = 0;
	for (;;) {
		attempt++;
		// The budget bounds the whole call, so it bounds each attempt too: a
		// budget below the per-attempt timeout (CVT_LLM_BUDGET_MS is tunable,
		// so that is reachable by configuration) must not be ignored just
		// because this is the first request.
		// Whole milliseconds inside the timer range, enforced here rather than
		// only on the env var: opts.budgetMs and opts.timeoutMs reach this same
		// call without passing budgetFromEnv, and AbortSignal.timeout throws on
		// a fractional delay and silently clamps an over-large one to 1ms.
		const attemptMs = Math.min(
			Math.floor(Math.min(perAttemptMs, remainingMs())),
			MAX_TIMER_MS,
		);
		if (attemptMs <= 0)
			throw new Error(
				`LLM ${task} (${cfg.model}): budget of ${budgetMs}ms exhausted before attempt ${attempt}`,
			);
		let res: Awaited<ReturnType<typeof undiciFetch>>;
		try {
			res = await undiciFetch(`${cfg.endpoint}/chat/completions`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${apiKeyFor(task)}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(attemptMs),
				dispatcher: llmAgent,
			});
		} catch (err) {
			// Network-level failure (connection reset, DNS, TLS read) — retry with
			// backoff just like an overloaded-platform response.
			const backoff = attempt * 15_000;
			const why =
				err instanceof Error
					? err.cause instanceof Error
						? err.cause.message
						: err.message
					: String(err);
			if (attempt <= 4 && !outOfBudget(backoff)) {
				console.log(
					`LLM ${task} network error (attempt ${attempt}): ${why} — retrying`,
				);
				await new Promise((r) => setTimeout(r, backoff));
				continue;
			}
			if (attempt <= 4)
				console.log(
					`LLM ${task} network error (attempt ${attempt}): ${why} — out of budget after ${Math.round((Date.now() - startedAt) / 1000)}s, giving up`,
				);
			throw err;
		}
		if ((res.status === 429 || res.status >= 500) && attempt <= 4) {
			// Rate limits are per-minute token windows; short waits burn retries
			// inside the same window.
			const backoff = attempt * 45_000;
			if (outOfBudget(backoff)) {
				console.log(
					`LLM ${task} HTTP ${res.status} (attempt ${attempt}) — out of budget after ${Math.round((Date.now() - startedAt) / 1000)}s, giving up`,
				);
				throw new Error(
					`LLM ${task} (${cfg.model}) HTTP ${res.status}: retry budget exhausted`,
				);
			}
			await new Promise((r) => setTimeout(r, backoff));
			continue;
		}
		if (!res.ok) {
			throw new Error(
				`LLM ${task} (${cfg.model}) HTTP ${res.status}: ${(await res.text()).slice(0, 400)}`,
			);
		}
		const data = (await res.json()) as {
			choices: Array<{
				message: { content: string | null };
				finish_reason?: string;
			}>;
			model?: string;
			usage?: { prompt_tokens?: number; completion_tokens?: number };
		};
		const content = data.choices?.[0]?.message?.content;
		if (!content) {
			// An HTTP 200 with no text: a provider hiccup, or hidden reasoning
			// that spent all of max_tokens (2026-10-31 w43, 2026-11-02 w45 podcast
			// generator). Log why, then retry like a 5xx — a fresh sample usually
			// answers, and a failed firing otherwise costs the podcast hours.
			const why = `finish_reason=${data.choices?.[0]?.finish_reason ?? "?"} usage=${JSON.stringify(data.usage ?? {})}`;
			const backoff = attempt * 5_000;
			if (attempt <= 4 && !outOfBudget(backoff)) {
				console.log(
					`LLM ${task} empty completion (attempt ${attempt}, ${why}) — retrying`,
				);
				await new Promise((r) => setTimeout(r, backoff));
				continue;
			}
			throw new Error(
				`LLM ${task} (${cfg.model}) returned an empty completion (${why})`,
			);
		}
		return { content, model: data.model ?? cfg.model, usage: data.usage };
	}
}

const ANTHROPIC_PREFIX = "anthropic/";
let anthropic: Anthropic | undefined;

// ponytail: image parts are DO-only; convert them to Anthropic image blocks if
// a vision task is ever pointed at Claude.
function textOf(task: LlmTask, m: ChatMessage): string {
	if (typeof m.content === "string") return m.content;
	throw new Error(
		`LLM ${task}: image input is not wired for anthropic/ models`,
	);
}

// Claude through the official SDK (reads ANTHROPIC_API_KEY). Differences from
// the DO path, all deliberate: no temperature (current Claude models reject
// it with HTTP 400), reasoningEffort maps to output_config.effort, and there is
// no json_object mode, so the judge's "Return ONLY a JSON object" prompt plus
// parseJsonResponse's fence stripping carry it. The SDK retries 429/5xx and
// network errors itself; the budget bounds the whole call through one signal.
async function chatAnthropic(
	task: LlmTask,
	messages: ChatMessage[],
	opts: Parameters<typeof chat>[2] = {},
): Promise<ChatResult> {
	const model = LLM_TASKS[task].model.slice(ANTHROPIC_PREFIX.length);
	anthropic ??= new Anthropic({ maxRetries: 4 });
	const signal = AbortSignal.timeout(
		Math.min(Math.floor(opts.budgetMs ?? budgetFromEnv()), MAX_TIMER_MS),
	);
	const system = messages
		.filter((m) => m.role === "system")
		.map((m) => textOf(task, m))
		.join("\n\n");
	// ponytail: three tries on an empty answer, mirroring the DO path's
	// empty-completion retry without its backoff; the signal still caps it.
	for (let attempt = 1; ; attempt++) {
		const res = await anthropic.beta.messages.create(
			{
				model,
				max_tokens: opts.maxTokens ?? 4096,
				...(system && { system }),
				messages: messages
					.filter((m) => m.role !== "system")
					.map((m) => ({
						role: m.role as "user" | "assistant",
						content: textOf(task, m),
					})),
				...(opts.reasoningEffort && {
					output_config: { effort: opts.reasoningEffort },
				}),
				// A policy decline reruns on the server's default fallback model
				// instead of failing the run; a no-op on models without fallbacks.
				betas: ["server-side-fallback-2026-07-01"],
				fallbacks: "default",
			},
			// timeout caps each SDK attempt like the DO path's perAttemptMs; the
			// signal still caps the whole call.
			{ signal, ...(opts.timeoutMs && { timeout: opts.timeoutMs }) },
		);
		const content = res.content
			.flatMap((b) => (b.type === "text" ? [b.text] : []))
			.join("");
		const usage = {
			prompt_tokens: res.usage.input_tokens,
			completion_tokens: res.usage.output_tokens,
		};
		if (content) return { content, model: res.model, usage };
		const why = `stop_reason=${res.stop_reason} usage=${JSON.stringify(usage)}`;
		if (res.stop_reason === "refusal" || attempt >= 3)
			throw new Error(`LLM ${task} (${model}) returned no text (${why})`);
		console.log(
			`LLM ${task} empty completion (attempt ${attempt}, ${why}) — retrying`,
		);
	}
}

// Parse a judge/extractor response that should be a single JSON object; strips
// accidental markdown fences before parsing.
export function parseJsonResponse<T>(content: string): T {
	const stripped = content
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/, "");
	return JSON.parse(stripped) as T;
}
