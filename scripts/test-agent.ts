import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";
import Anthropic from "@anthropic-ai/sdk";
import { createActorSystem } from "@kylewillett/troupe";
import { inMemoryPersistence } from "@kylewillett/troupe/persistence";
import { startRun } from "@kylewillett/steadfast";
import type { AnthropicClient } from "@kylewillett/steadfast/anthropic";
import { classifyApiError, claudeModel, SUBMITTED, TOOLS_VERSION, triage, triageAgent, type TriageOptions, type TriageResult } from "../src/agent.js";
import { DATASETS, generateDatasetFor } from "../src/generator/index.js";
import { getPrompt, PROMPTS } from "../src/prompts.js";
import { loadIncident } from "../src/tools.js";
import { toIncidentView } from "../src/types.js";

/**
 * Drives the agent, on Steadfast, with a scripted fake Anthropic client: no API
 * key, no network, deterministic. The fake is structural, as Steadfast's adapter
 * takes it, so every request goes through the adapter as a real one would. Each
 * test scripts what "the model" says turn by turn and checks what the run sends
 * back. Run: npm run test:agent
 */

const here = dirname(fileURLToPath(import.meta.url));
const incident = loadIncident(resolve(here, "../incidents/generated/gen-023.json"));
const view = toIncidentView(incident);
const N = view.logs.length;

// ---- Scripted fake client ----------------------------------------------------

type Block = Record<string, unknown>;
type Usage = Record<string, number | null>;
type Turn = { content: Block[]; stop?: string; usage?: Usage; delayMs?: number } | Error | "hang";

let ids = 0;
const tool = (name: string, input: Record<string, unknown> = {}): Block => ({ type: "tool_use", id: `toolu_${++ids}`, name, input, caller: { type: "direct" } });
const text = (t: string): Block => ({ type: "text", text: t, citations: null });
const thinking = (): Block => ({ type: "thinking", thinking: "", signature: "sig-abc" });

const verdict = (evidence = [1, 2], rootCause = "config_error") => ({
  hypotheses: [{ rootCause, confidence: 0.8, evidenceLines: evidence, reasoning: "because" }],
  recommendedAction: "roll back",
});
const submit = (evidence?: number[]) => tool("submit_triage", verdict(evidence));
/** The closing turn after a submit: the run ends when the model stops calling tools. */
const close = (): Turn => ({ content: [text("Done.")] });

interface Request {
  model: string;
  max_tokens: number;
  system?: string;
  messages: Array<{ role: string; content: string | Block[] }>;
  tools?: Block[];
  output_config?: { effort?: string };
  cache_control?: unknown;
  betas?: unknown;
  fallbacks?: unknown;
}

interface Fake {
  client: AnthropicClient;
  /** Snapshot of each request's params at call time. */
  requests: Request[];
  /** How many times `stream` was called: the agent asks for one response per request. */
  streams: number;
}

function fakeClient(script: Turn[]): Fake {
  const fake: Fake = { client: undefined as unknown as AnthropicClient, requests: [], streams: 0 };
  const create = async (params: Request, options: { signal: AbortSignal }) => {
    fake.requests.push(structuredClone(params));
    const turn = script.shift();
    if (!turn) throw new Error("fake model: script exhausted");
    if (turn === "hang") {
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }
    if (turn instanceof Error) throw turn;
    if (turn.delayMs) await new Promise((r) => setTimeout(r, turn.delayMs));
    const stop = turn.stop ?? (turn.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn");
    return {
      id: `msg_${fake.requests.length}`,
      type: "message",
      role: "assistant",
      model: params.model,
      content: turn.content,
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...turn.usage },
    };
  };
  const stream = () => {
    fake.streams += 1;
    throw new Error("fake model: the agent should not stream");
  };
  fake.client = { beta: { messages: { create, stream } } } as unknown as AnthropicClient;
  return fake;
}

/** What the run sent back on request `i`: the last user message's blocks. */
function sentBack(fake: Fake, i: number) {
  const last = fake.requests[i].messages.at(-1)!;
  assert.equal(last.role, "user");
  return last.content as Block[];
}
const results = (blocks: Block[]) => blocks.filter((b) => b.type === "tool_result");

async function run(script: Turn[], opts: TriageOptions = {}): Promise<{ r: TriageResult; fake: Fake }> {
  const fake = fakeClient(script);
  const r = await triage(view, { client: fake.client, ...opts });
  return { r, fake };
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

// ---- Tests -------------------------------------------------------------------

console.log(`Agent on Steadfast against a scripted client (incident ${view.id}, ${N} lines)`);

await check("parallel tool calls: every call answered, in order, in one user message", async () => {
  const a = tool("search_logs", { level: "ERROR", limit: 5 });
  const b = tool("get_context", { line: 10, before: 1, after: 1 });
  const c = tool("list_services");
  const { r, fake } = await run([{ content: [text("looking"), a, b, c] }, { content: [submit()] }, close()]);
  assert.equal(r.outcome, "submitted");
  const back = results(sentBack(fake, 1));
  assert.deepEqual(back.map((x) => x.tool_use_id), [a.id, b.id, c.id]);
  assert.ok(back.every((x) => !x.is_error));
  assert.equal(r.toolCalls, 3);
});

await check("submit alongside other calls: all answered, verdict recorded, then one closing turn", async () => {
  const { r, fake } = await run([{ content: [tool("list_services"), submit()] }, close()]);
  assert.equal(r.outcome, "submitted");
  assert.equal(fake.requests.length, 2);
  assert.equal(r.trace.length, 2);
  assert.equal(results(sentBack(fake, 1))[1].content, SUBMITTED);
  assert.equal(r.iterations, 2);
});

await check("a second submit in the same turn is answered, but the first counts", async () => {
  const { r } = await run([{ content: [submit([1]), tool("submit_triage", verdict([2], "bad_deploy"))] }, close()]);
  assert.equal(r.verdict?.hypotheses[0].rootCause, "config_error");
});

await check("invalid triage (schema or nonexistent lines) is rejected with a fixable error", async () => {
  const badSchema = tool("submit_triage", { hypotheses: [{ rootCause: "gremlins", confidence: 2 }] });
  const badLines = submit([1, N + 5]);
  const noEvidence = submit([]);
  const { r, fake } = await run([{ content: [badSchema] }, { content: [badLines] }, { content: [noEvidence] }, { content: [submit()] }, close()]);
  assert.equal(r.outcome, "submitted");
  const [e1] = results(sentBack(fake, 1));
  const [e2] = results(sentBack(fake, 2));
  const [e3] = results(sentBack(fake, 3));
  assert.ok(e1.is_error && /Invalid input for submit_triage/.test(String(e1.content)) && /rootCause/.test(String(e1.content)));
  assert.ok(e2.is_error && String(e2.content).includes(`#${N + 5}`));
  assert.ok(e3.is_error && String(e3.content).includes("cites no evidenceLines"));
});

await check("bad tool arguments come back as an error result at once, not a crash or a retry", async () => {
  const started = Date.now();
  const { r, fake } = await run([
    { content: [tool("get_context", { line: "ten" }), tool("search_logs", { since: "yesterday" }), tool("nope")] },
    { content: [submit()] },
    close(),
  ]);
  assert.equal(r.outcome, "submitted");
  const back = results(sentBack(fake, 1));
  assert.ok(back[0].is_error && String(back[0].content).includes("Invalid input for get_context"));
  assert.ok(back[1].is_error && String(back[1].content).includes(`can't read time "yesterday"`));
  assert.ok(back[2].is_error, "an unknown tool is an error result");
  // A retry would wait a second at least: bad input is never retried.
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
});

await check("a plain-text reply ends the investigation as no_verdict (Steadfast doesn't nudge)", async () => {
  const { r, fake } = await run([{ content: [text("I think it's config.")] }]);
  assert.equal(r.outcome, "no_verdict");
  assert.equal(fake.requests.length, 1);
});

await check("iteration budget: the run ends at maxIterations as budget_exhausted", async () => {
  const forever = (): Turn => ({ content: [tool("search_logs", { query: `q${ids}` })] });
  const { r, fake } = await run([forever(), forever(), forever(), forever()], { budget: { maxIterations: 3 } });
  assert.equal(r.outcome, "budget_exhausted");
  assert.equal(r.budgetHit, "maxIterations");
  assert.equal(fake.requests.length, 3);
});

await check("token budget: a response past it ends the run, and a submit in it isn't run", async () => {
  const { r } = await run([{ content: [tool("list_services")], usage: { input_tokens: 4_000 } }, { content: [submit()], usage: { input_tokens: 6_000 } }, close()], {
    budget: { maxTotalTokens: 10_000 },
  });
  assert.equal(r.outcome, "budget_exhausted");
  assert.equal(r.budgetHit, "maxTotalTokens");
  assert.equal(r.verdict, null);
});

await check("deadline: a model call still running at the deadline ends the run as budget_exhausted", async () => {
  const { r } = await run([{ content: [tool("list_services")] }, { content: [submit()], delayMs: 300 }, close()], { budget: { deadlineMs: 100 } });
  assert.equal(r.outcome, "budget_exhausted");
  assert.equal(r.budgetHit, "deadlineMs");
});

await check("max_tokens ends the run as no_verdict, and a call cut off by it isn't run", async () => {
  const { r } = await run([{ content: [tool("list_services"), tool("search_logs", { query: "par" })], stop: "max_tokens" }]);
  assert.equal(r.outcome, "no_verdict");
  assert.match(r.error ?? "", /output limit/);
  assert.equal(r.trace.length, 0);
});

await check("refusal ends the investigation with outcome refused, with no fallback model", async () => {
  const { r, fake } = await run([{ content: [], stop: "refusal" }]);
  assert.equal(r.outcome, "refused");
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0].fallbacks, undefined);
  assert.equal(fake.requests[0].betas, undefined);
});

await check("pause_turn resumes without adding a user message", async () => {
  const { r, fake } = await run([{ content: [text("…")], stop: "pause_turn" }, { content: [submit()] }, close()]);
  assert.equal(r.outcome, "submitted");
  assert.equal(fake.requests[1].messages.at(-1)!.role, "assistant");
});

const headers = new Headers();
await check("API errors that retrying can't fix end as api_error with a kind, never a throw", async () => {
  const cases: Array<[Error, string]> = [
    [new Anthropic.BadRequestError(400, {}, "bad", headers), "bad_request"],
    [new Anthropic.AuthenticationError(401, {}, "nope", headers), "auth"],
    [new Anthropic.APIError(402, { type: "error", error: { type: "billing_error", message: "Your credit balance is too low" } }, "low credit", headers), "billing"],
    [new Anthropic.NotFoundError(404, {}, "model not found", headers), "not_found"],
  ];
  for (const [err, kind] of cases) {
    const { r, fake } = await run([{ content: [tool("list_services")] }, err]);
    assert.equal(r.outcome, "api_error");
    assert.equal(r.apiErrorKind, kind);
    assert.equal(r.trace.length, 1, "work done before the failure is kept");
    assert.equal(fake.requests.length, 2, "not retried");
  }
});

await check("a rate limit is retried by Steadfast, and the investigation carries on", async () => {
  const limited = new Anthropic.RateLimitError(429, {}, "rate limited", new Headers({ "retry-after-ms": "10" }));
  const { r, fake } = await run([{ content: [tool("list_services")] }, limited, { content: [submit()] }, close()]);
  assert.equal(r.outcome, "submitted");
  assert.equal(fake.requests.length, 4);
  assert.deepEqual(fake.requests[2].messages, fake.requests[1].messages, "the retry sends the same request");
});

await check("errors are classified by the SDK error the adapter keeps as the cause", async () => {
  const wrap = (cause: unknown) => new Error("ModelError", { cause });
  assert.equal(classifyApiError(wrap(new Anthropic.RateLimitError(429, {}, "x", headers))), "rate_limited");
  assert.equal(classifyApiError(wrap(new Anthropic.InternalServerError(529, {}, "x", headers))), "overloaded");
  assert.equal(classifyApiError(wrap(new Anthropic.InternalServerError(500, {}, "x", headers))), "server");
  assert.equal(classifyApiError(wrap(new Anthropic.APIConnectionError({ message: "reset" }))), "connection");
  assert.equal(classifyApiError(wrap(new Anthropic.APIConnectionTimeoutError())), "timeout");
  assert.equal(classifyApiError(new Error("plain")), "other");
});

await check("tool output reaches the model as plain text, not a JSON string", async () => {
  const { fake } = await run([{ content: [tool("list_services")] }, { content: [submit()] }, close()]);
  const [out] = results(sentBack(fake, 1));
  assert.equal(typeof out.content, "string");
  assert.ok(String(out.content).includes("\n") && !String(out.content).startsWith('"'));
});

await check("repeating an identical call runs it again, with the same result", async () => {
  const { r } = await run([
    { content: [tool("search_logs", { level: "WARN", query: "pool" })] },
    { content: [tool("search_logs", { query: "pool", level: "WARN" })] },
    { content: [submit()] },
    close(),
  ]);
  assert.equal(r.outcome, "submitted");
  assert.equal(r.trace[0].output, r.trace[1].output);
  assert.equal(r.toolCalls, 2);
});

await check("history is append-only: every request extends the previous one unchanged", async () => {
  const { fake } = await run([
    { content: [thinking(), tool("list_services")] },
    { content: [thinking(), tool("search_logs", { query: "x" }), tool("get_context", { line: 3 })] },
    { content: [submit()] },
    close(),
  ]);
  for (let i = 1; i < fake.requests.length; i++) {
    const prev = fake.requests[i - 1].messages;
    const cur = fake.requests[i].messages;
    assert.ok(cur.length > prev.length);
    assert.deepEqual(cur.slice(0, prev.length), prev, `request ${i} rewrote history`);
  }
  // Thinking blocks are sent back exactly as returned.
  const replayed = fake.requests[1].messages[1].content as Block[];
  assert.deepEqual(replayed[0], thinking());
});

await check("long v2 haystack: a 200-line search is cut at the output cap with a hint; the overview stays small; time ranges work", async () => {
  const largest = generateDatasetFor(DATASETS.v2Dev).reduce((a, g) => (g.incident.logs.length > a.incident.logs.length ? g : a)).incident;
  const big = toIncidentView(largest);
  const mid = big.logs[Math.floor(big.logs.length / 2)].ts;
  const fake = fakeClient([
    { content: [tool("search_logs", { limit: 200 }), tool("search_logs", { since: mid, until: mid, limit: 200 })] },
    { content: [tool("submit_triage", verdict([1]))] },
    close(),
  ]);
  const r = await triage(big, { client: fake.client });
  assert.equal(r.outcome, "submitted");
  const [full, window] = r.trace;
  assert.ok(full.output.length < 12_200 && /output truncated at 12000 chars — narrow the query/.test(full.output), "capped with a hint");
  assert.ok(!full.isError);
  const windowLines = [...window.output.matchAll(/^#\d+ (\S+) /gm)].map((m) => m[1]);
  assert.ok(windowLines.length > 0 && windowLines.every((ts) => ts === mid), "since/until reach the middle of the log");
  const opening = String(fake.requests[0].messages[0].content);
  assert.ok(opening.length < 4000, `opening message is ${opening.length} chars for ${big.logs.length} lines`);
});

await check("tools are versioned: search_logs offers since/until, on tools v3", async () => {
  const { fake } = await run([{ content: [submit()] }, close()]);
  const search = fake.requests[0].tools!.find((t) => t.name === "search_logs")!;
  const props = (search.input_schema as { properties: Record<string, unknown> }).properties;
  assert.ok("since" in props && "until" in props);
  assert.equal(TOOLS_VERSION, 3);
});

await check("requests go through the adapter's create: prompt caching, the effort, 16k output, no fallback, a stable system prompt and tool list", async () => {
  const { fake } = await run([{ content: [tool("list_services")] }, { content: [submit()] }, close()], { effort: "low", model: "claude-haiku-5-5" });
  const [a, b] = fake.requests;
  assert.equal(fake.streams, 0);
  assert.equal(a.model, "claude-haiku-5-5");
  assert.deepEqual(a.cache_control, { type: "ephemeral" });
  assert.deepEqual(a.output_config, { effort: "low" });
  assert.equal(a.max_tokens, 16_000);
  assert.equal(a.fallbacks, undefined);
  assert.equal(a.system, b.system);
  assert.deepEqual(a.tools, b.tools);
});

await check("with no effort chosen, the model's own default is sent", async () => {
  const opus = fakeClient([{ content: [text("x")] }]);
  const haiku = fakeClient([{ content: [text("x")] }]);
  const signal = new AbortController().signal;
  const request = { system: "s", transcript: [{ role: "user" as const, text: "hi" }], tools: [] };
  await claudeModel(opus.client, "claude-opus-5-5", undefined).call(request, { signal });
  await claudeModel(haiku.client, "claude-haiku-5-5", undefined).call(request, { signal });
  assert.deepEqual(opus.requests[0].output_config, { effort: "medium" });
  assert.deepEqual(haiku.requests[0].output_config, { effort: "high" });
});

await check("the ground-truth label never reaches the model", async () => {
  const { fake } = await run([{ content: [tool("list_services")] }, { content: [submit()] }, close()]);
  const sent = JSON.stringify(fake.requests);
  assert.ok(!sent.includes(incident.label.explanation.slice(0, 60)));
  assert.ok(!sent.includes('"label"'));
});

await check("usage, iterations and duration are accounted, with cache reads and writes apart", async () => {
  const { r } = await run([
    { content: [tool("list_services")], usage: { cache_creation_input_tokens: 800 } },
    { content: [submit()], usage: { cache_read_input_tokens: 500 } },
    close(),
  ]);
  assert.equal(r.iterations, 3);
  assert.equal(r.usage.inputTokens, 3000);
  assert.equal(r.usage.outputTokens, 300);
  assert.equal(r.usage.cacheReadTokens, 500);
  assert.equal(r.usage.cacheWriteTokens, 800);
  assert.ok(r.durationMs >= 0);
});

await check("prompt versions: the chosen version's system prompt is sent and recorded; unknown versions are rejected", async () => {
  const v1 = await run([{ content: [submit()] }, close()], { prompt: "v1" });
  const v2 = await run([{ content: [submit()] }, close()], { prompt: "v2" });
  assert.equal(v1.fake.requests[0].system, PROMPTS.v1.system);
  assert.equal(v2.fake.requests[0].system, PROMPTS.v2.system);
  assert.notEqual(PROMPTS.v1.system, PROMPTS.v2.system);
  assert.equal(v1.r.prompt, "v1");
  assert.equal(v2.r.prompt, "v2");
  await assert.rejects(run([{ content: [submit()] }, close()], { prompt: "v999" }), /Unknown prompt version/);
});

await check("a run cut off mid-investigation resumes from its journal, with no answered model call made again", async () => {
  const persistence = inMemoryPersistence();
  // The first process: step 1 is answered and its tool runs, then step 2's call never returns, and the process stops.
  const first = fakeClient([{ content: [tool("list_services")] }, "hang"]);
  const a = triageAgent(view, undefined, { model: claudeModel(first.client, "claude-opus-5-5", undefined), persistence });
  const system = createActorSystem();
  let toolsDone!: () => void;
  const journaled = new Promise<void>((r) => (toolsDone = r));
  const handle = startRun(system, a, view.id, {
    input: getPrompt().firstMessage(view),
    onProgress: (p) => {
      if (p.type === "journaled" && p.event.type === "toolFinished") toolsDone();
    },
  });
  handle.done.catch(() => {}); // it never finishes in this process
  await journaled;
  while (first.requests.length < 2) await new Promise((r) => setTimeout(r, 5));
  await system.terminate();

  // The second process, on the same journal: it asks step 2 again, and never step 1.
  const second = fakeClient([{ content: [submit()] }, close()]);
  const r = await triage(view, { client: second.client, persistence });
  assert.equal(r.outcome, "submitted");
  assert.equal(second.requests.length, 2);
  assert.deepEqual(second.requests[0].messages, first.requests[1].messages, "step 2 is asked again exactly as before");
  assert.equal(r.trace[0].tool, "list_services");
  assert.equal(r.iterations, 3);
});

await check("no code but Steadfast's adapter calls the SDK", async () => {
  const srcDir = resolve(here, "../src");
  const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  for (const f of files) {
    // Comments may name the SDK's methods; code may not call them.
    const code = readFileSync(resolve(srcDir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.ok(!/\.messages\.(create|stream|countTokens)\b|\.beta\./.test(code), `${f} calls the SDK itself`);
  }
  // The one client made in src/ is handed straight to the adapter.
  const agentCode = readFileSync(resolve(srcDir, "agent.ts"), "utf8");
  assert.equal((agentCode.match(/new Anthropic\(/g) ?? []).length, 1);
  assert.match(agentCode, /claudeModel\(opts\.client \?\? \(new Anthropic\(\)/);
});

console.log(`\n${passed} checks passed.`);
