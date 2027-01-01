// Per-task LLM config (PLAN.md model ladder). Every task is repointable via
// env without code changes. A model named "anthropic/<id>" goes to the Claude
// API (ANTHROPIC_API_KEY) instead of DO, which no default does any more;
// everything else is a DO model name,
// verifiable against the DigitalOcean Inference catalog with `npm run llm:check`.
import { join } from "node:path";
import { ROOT } from "../store.ts";

try {
	process.loadEnvFile(join(ROOT, ".env"));
} catch {
	// no .env yet — fine for everything except live LLM calls
}

export type LlmTask =
	| "generator"
	| "judge"
	| "judge_backup"
	| "escalation"
	| "vision";

export interface TaskConfig {
	model: string;
	endpoint: string; // OpenAI-compatible base URL (no trailing slash)
	temperature: number; // not sent to FIXED_TEMPERATURE_MODELS
}

// DO models whose temperature cannot be set, so client.ts leaves it out.
// Moonshot fixes kimi-k3.2-flash at 1.0 and says to omit the field; its own API
// answers any other value with an error. Whether DO rejects or ignores one is
// untested. Moonshot documents the same rule for kimi-k3 and kimi-k3.1-pro, but
// both have answered on DO with the temperatures set below, so they stay as
// they are.
export const FIXED_TEMPERATURE_MODELS: ReadonlySet<string> = new Set([
	"kimi-k3.2-flash",
]);

// First set env var wins.
const API_KEY_ENVS = ["DO_INFERENCE_API_KEY", "DO_GRADIENT_API_KEY"] as const;

const DO_ENDPOINT = (
	process.env.LLM_ENDPOINT ?? "https://inference.do-ai.run/v1"
).replace(/\/$/, "");

export const LLM_TASKS: Record<LlmTask, TaskConfig> = {
	// Long-context generator: full transcript + agenda packet in one call.
	generator: {
		model: process.env.CVT_MODEL_GENERATOR ?? "deepseek-v4.1-flash-1017",
		endpoint: DO_ENDPOINT,
		temperature: 0.1,
	},
	// Back on DO since 2026-11-30, to stop paying for the Claude API: DeepSeek
	// generates, GLM Flash judges, so the judge is again a different family
	// from the generator. From 2026-11-02 until then Claude did both (Sonnet
	// wrote, Opus judged); set CVT_MODEL_GENERATOR=anthropic/claude-sonnet-5-5
	// and CVT_MODEL_JUDGE=anthropic/claude-opus-5-5 to go back.
	//
	// Measured 2026-11-30 on 16 drafts with a planted error and 8 clean ones:
	// glm-5.3-flash caught 16 of 16 and failed 1 clean draft; Opus caught 16 of
	// 16 and failed none, at 40 times the cost per verdict.
	//
	// Was qwen3.5-397b-a17b until 2026-09-14. A 397B judge over a podcast
	// transcript ran past the 15-minute client timeout and took the weekly
	// episode down with it; the verdict JSON is long (one claims[] entry per
	// cited turn) and nothing capped it. See the retry budget in client.ts.
	judge: {
		model: process.env.CVT_MODEL_JUDGE ?? "glm-5.3-flash",
		endpoint: DO_ENDPOINT,
		temperature: 0,
	},
	// Backup judge when the primary is overloaded: a different family from
	// both the generator and the primary judge, so a fallback verdict is
	// uncorrelated with the draft. kimi-k3.1-pro replaced kimi-k3 on
	// 2026-11-30: 16 of 16 planted errors, no clean draft failed, 3.5s median,
	// and a third cheaper.
	//
	// Measured on the same held podcast draft, 2026-09-14: kimi-k3 10.2s and a
	// clean verdict; qwen3.5-397b-a17b never returned (three runs, each dead at
	// 300s); glm-5.2 answers HTTP 400 to reasoning_effort, which the judge call
	// now depends on. Those two are why the backup is not simply the old primary.
	judge_backup: {
		model: process.env.CVT_MODEL_JUDGE_BACKUP ?? "kimi-k3.1-pro",
		endpoint: DO_ENDPOINT,
		temperature: 0,
	},
	// For post types that repeatedly fail gates or unusually contentious meetings.
	escalation: {
		model: process.env.CVT_MODEL_ESCALATION ?? "kimi-k3",
		endpoint: DO_ENDPOINT,
		temperature: 0.1,
	},
	// Reads event flyers that arrive only as images (cym-newsletter-mail). The
	// one vision model a standard DO key can call; it takes at most 4 images
	// per request, so callers send one image at a time.
	vision: {
		model: process.env.CVT_MODEL_VISION ?? "nemotron-3.5-super-vl",
		endpoint: DO_ENDPOINT,
		temperature: 0,
	},
};

export function apiKeyFor(_task: LlmTask): string {
	for (const name of API_KEY_ENVS) {
		const key = process.env[name];
		if (key) return key;
	}
	throw new Error(
		"DO_INFERENCE_API_KEY is not set — create a model access key in the DigitalOcean control panel " +
			"(INFERENCE -> Manage -> Create model access key) and put it in .env (see .env.example; " +
			"DO_GRADIENT_API_KEY is also accepted)",
	);
}
