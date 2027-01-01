// The retry budget: chat() must stop retrying while there is still time left
// in the caller's window, instead of starting an attempt that is certain to be
// killed. Before this existed, the judge's four attempts at 15 minutes each
// added up to an hour inside a systemd unit that allows 30 minutes, so the
// first retry could never finish — it only guaranteed a SIGTERM mid-attempt.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";

let server: Server;
let requests = 0;
// How many requests get an HTTP 200 with empty content before a real answer.
// Undefined: accept the connection and never answer, so every attempt ends at
// its own timeout rather than on a response.
let emptyReplies: number | undefined;
const anthropicBodies: Record<string, unknown>[] = [];
const doBodies: Record<string, unknown>[] = [];

before(async () => {
	server = createServer((req, res) => {
		requests++;
		if (req.url?.startsWith("/v1/messages")) {
			// Claude API shape: one empty turn, then text.
			let raw = "";
			req.on("data", (c) => {
				raw += c;
			});
			req.on("end", () => {
				anthropicBodies.push(JSON.parse(raw));
				const empty = anthropicBodies.length === 1;
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						id: "msg_test",
						type: "message",
						role: "assistant",
						model: "claude-sonnet-5-5",
						content: empty ? [] : [{ type: "text", text: "ok" }],
						stop_reason: empty ? "max_tokens" : "end_turn",
						usage: { input_tokens: 10, output_tokens: 2 },
					}),
				);
			});
			return;
		}
		if (emptyReplies === undefined) return;
		const content = requests <= emptyReplies ? null : "ok";
		let raw = "";
		req.on("data", (c) => {
			raw += c;
		});
		req.on("end", () => {
			doBodies.push(JSON.parse(raw));
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					choices: [{ message: { content }, finish_reason: "length" }],
				}),
			);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as { port: number };
	process.env.LLM_ENDPOINT = `http://127.0.0.1:${port}/v1`;
	process.env.DO_INFERENCE_API_KEY = "test-key";
	process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
	process.env.ANTHROPIC_API_KEY = "test-key";
});

after(() => server.close());

describe("chat retry budget", () => {
	test("gives up inside the budget instead of starting a doomed attempt", async () => {
		const { chat } = await import("./client.ts");
		requests = 0;
		const startedAt = Date.now();
		await assert.rejects(
			chat("judge_backup", [{ role: "user", content: "hi" }], {
				timeoutMs: 300,
				budgetMs: 1_000,
			}),
		);
		const elapsed = Date.now() - startedAt;
		// One attempt, then the 15s backoff plus another 300ms attempt cannot
		// fit in the 1s budget, so it throws rather than sleeping into the wall.
		assert.equal(requests, 1);
		assert.ok(
			elapsed < 5_000,
			`should fail fast once out of budget, took ${elapsed}ms`,
		);
	});

	test("bounds the first attempt too when the budget is under the timeout", async () => {
		const { chat } = await import("./client.ts");
		requests = 0;
		const startedAt = Date.now();
		// The budget, not the 30s per-attempt timeout, has to end this attempt.
		await assert.rejects(
			chat("judge_backup", [{ role: "user", content: "hi" }], {
				timeoutMs: 30_000,
				budgetMs: 400,
			}),
		);
		const elapsed = Date.now() - startedAt;
		assert.equal(requests, 1);
		assert.ok(
			elapsed < 5_000,
			`budget should cap the attempt, took ${elapsed}ms`,
		);
	});

	test("a fractional budget from a caller never reaches AbortSignal.timeout", async () => {
		const { chat } = await import("./client.ts");
		requests = 0;
		// opts.budgetMs skips budgetFromEnv, so the guard has to sit at the use
		// site: unfloored, this rejects with ERR_OUT_OF_RANGE before sending.
		await assert.rejects(
			chat("judge_backup", [{ role: "user", content: "hi" }], {
				timeoutMs: 300.7,
				budgetMs: 1_000.5,
			}),
			(err: Error) => !/out of range/i.test(err.message),
		);
		assert.equal(requests, 1);
	});

	test("retries an empty completion instead of failing the run", async () => {
		const { chat } = await import("./client.ts");
		requests = 0;
		emptyReplies = 1;
		try {
			// No timeoutMs/budgetMs: the default call shape (escalation stays on DO), where
			// the defaults once left no room for any retry.
			const res = await chat("escalation", [{ role: "user", content: "hi" }]);
			assert.equal(res.content, "ok");
			assert.equal(requests, 2);
		} finally {
			emptyReplies = undefined;
		}
	});

	test("sends the task's temperature, except to a model that fixes its own", async () => {
		const { chat } = await import("./client.ts");
		const { LLM_TASKS } = await import("./config.ts");
		const previous = LLM_TASKS.generator.model;
		emptyReplies = 0;
		const bodyFor = async (model: string) => {
			LLM_TASKS.generator.model = model;
			await chat("generator", [{ role: "user", content: "hi" }], {
				maxTokens: 16384,
				reasoningEffort: "low",
			});
			return doBodies.at(-1);
		};
		const shared = {
			messages: [{ role: "user", content: "hi" }],
			max_tokens: 16384,
			reasoning_effort: "low",
		};
		try {
			assert.deepEqual(await bodyFor("kimi-k3.2-flash"), {
				...shared,
				model: "kimi-k3.2-flash",
			});
			// The Kimi models already in use keep the temperature they run with.
			for (const model of [
				"deepseek-v4.1-flash-1017",
				"kimi-k3",
				"kimi-k3.1-pro",
			])
				assert.deepEqual(await bodyFor(model), {
					...shared,
					model,
					temperature: 0.1,
				});
		} finally {
			LLM_TASKS.generator.model = previous;
			emptyReplies = undefined;
		}
	});

	test("an anthropic/ model goes to the Claude API, without temperature", async () => {
		const { chat } = await import("./client.ts");
		const { LLM_TASKS } = await import("./config.ts");
		const previous = LLM_TASKS.generator.model;
		LLM_TASKS.generator.model = "anthropic/claude-sonnet-5-5";
		try {
			const res = await chat(
				"generator",
				[
					{ role: "system", content: "sys" },
					{ role: "user", content: "hi" },
				],
				{ reasoningEffort: "low", budgetMs: 30_000 },
			);
			assert.equal(res.content, "ok");
			// The empty first answer was retried.
			assert.equal(anthropicBodies.length, 2);
			const body = anthropicBodies[0];
			assert.equal(body.model, "claude-sonnet-5-5");
			assert.equal(body.system, "sys");
			assert.equal(body.temperature, undefined);
			assert.deepEqual(body.output_config, { effort: "low" });
			assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
		} finally {
			LLM_TASKS.generator.model = previous;
		}
	});

	test("image input to an anthropic/ model fails before any request", async () => {
		const { chat } = await import("./client.ts");
		const { LLM_TASKS } = await import("./config.ts");
		const previous = LLM_TASKS.vision.model;
		LLM_TASKS.vision.model = "anthropic/claude-sonnet-5-5";
		const sent = anthropicBodies.length;
		try {
			await assert.rejects(
				chat("vision", [
					{
						role: "user",
						content: [
							{
								type: "image_url",
								image_url: { url: "data:image/png;base64," },
							},
						],
					},
				]),
				/image input is not wired/,
			);
			assert.equal(anthropicBodies.length, sent);
		} finally {
			LLM_TASKS.vision.model = previous;
		}
	});

	test("an unparseable CVT_LLM_BUDGET_MS falls back instead of disabling the budget", async () => {
		const { budgetFromEnv } = await import("./client.ts");
		const previous = process.env.CVT_LLM_BUDGET_MS;
		const withEnv = (v: string | undefined) => {
			if (v === undefined) delete process.env.CVT_LLM_BUDGET_MS;
			else process.env.CVT_LLM_BUDGET_MS = v;
			return budgetFromEnv();
		};
		try {
			assert.equal(withEnv(undefined), 600_000);
			assert.equal(withEnv("1234"), 1234);
			// Number("10m") is NaN, and every budget comparison against NaN is
			// false — silently restoring the unbounded retries the budget exists
			// to prevent.
			assert.equal(withEnv("10m"), 600_000);
			assert.equal(withEnv(""), 600_000);
			assert.equal(withEnv("0"), 600_000);
			assert.equal(withEnv("-5"), 600_000);
			// AbortSignal.timeout throws outright on a fractional delay.
			assert.equal(withEnv("1.5"), 600_000);
			// Above the 32-bit timer ceiling Node clamps to 1ms with a warning,
			// which would read as a budget already spent. The ceiling itself
			// stays usable.
			assert.equal(withEnv("2147483648"), 600_000);
			assert.equal(withEnv("2147483647"), 2_147_483_647);
		} finally {
			withEnv(previous);
		}
	});
});
