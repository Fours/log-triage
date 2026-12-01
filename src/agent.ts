import Anthropic from "@anthropic-ai/sdk";
import { createActorSystem } from "@kylewillett/troupe";
import { inMemoryPersistence, type Persistence, type StandardSchemaV1 } from "@kylewillett/troupe/persistence";
import {
  agent,
  readRun,
  startRun,
  tool,
  type Agent,
  type Model,
  type Outcome as RunOutcome,
  type RunReport,
  type RunTimeline,
} from "@kylewillett/steadfast";
import { anthropicModel, type AnthropicClient } from "@kylewillett/steadfast/anthropic";
import { z } from "zod";
import { ROOT_CAUSE_CATEGORIES, TriageVerdict, type IncidentView } from "./types.js";
import { correlateTrace, getContext, listServices, resolveTime, searchLogs } from "./tools.js";
import { getPrompt } from "./prompts.js";

export const DEFAULT_MODEL = process.env.TRIAGE_MODEL ?? "claude-opus-5-5";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const envEffort = process.env.TRIAGE_EFFORT as Effort | undefined;
/** Unset means the model's own default (medium on Opus 5.5). */
export const DEFAULT_EFFORT: Effort | undefined = envEffort && EFFORTS.includes(envEffort) ? envEffort : undefined;

/**
 * Hard limits on one investigation. They keep a confused or looping agent from
 * burning an eval run, and they make cost per incident bounded and comparable
 * across models. Steadfast enforces them: a run that reaches one ends there,
 * as `budget_exhausted` unless a triage was already submitted.
 */
export interface Budget {
  /** Model calls (turns) per investigation, the closing turn after submit_triage included. */
  maxIterations: number;
  /** Input (incl. cached) + output tokens across all turns. */
  maxTotalTokens: number;
  /** Wall-clock limit for the investigation, from its start, across restarts. */
  deadlineMs: number;
}

/**
 * Phase 2's limits, less the tool-call budget, which Steadfast has no equivalent
 * of, and with one more turn, since submit_triage can't end a run and the agent
 * takes a short closing turn after it. No budget bound in 384 investigations on v2.
 */
export const DEFAULT_BUDGET: Budget = {
  maxIterations: 21,
  maxTotalTokens: 600_000,
  deadlineMs: 5 * 60_000,
};

/** Tool output cap, so one broad search can't flood the context. */
const MAX_TOOL_OUTPUT_CHARS = 12_000;
/** Output tokens per response, as the loop asked for before Steadfast. */
const MAX_OUTPUT_TOKENS = 16_000;

/**
 * Version of the tool set the agent sees, recorded with every run like the
 * prompt version. 1: Phase 0–5 tools. 2: search_logs gains since/until (Phase 7, T5).
 * 3: the loop runs on Steadfast (Phase 8). submit_triage's result asks the agent
 * to end its turn, bad input comes back in Steadfast's words, and a repeated call
 * is answered again rather than flagged as a repeat.
 */
export const TOOLS_VERSION = 3;

/** What runs the loop, recorded with every run from tools v3 on. */
export const RUNTIME = "steadfast";

/** One investigation step the agent took — the record the eval scores and the UI can replay. */
export interface TraceStep {
  tool: string;
  input: unknown;
  output: string;
  isError?: boolean;
  /** True when this exact call was already made and the earlier result was reused (tools v1 and v2 only). */
  repeated?: boolean;
}

/**
 * How the investigation ended. Phase 3 counts these per model, since
 * "never answered" is a different failure from "answered wrong".
 */
export type Outcome =
  | "submitted" // a schema-valid verdict was recorded
  | "budget_exhausted" // hit a limit without submitting
  | "no_verdict" // ended its turn in text, or hit the output limit, without submitting
  | "refused" // the model refused
  | "api_error"; // the API failed after retries, or rejected the request

export type ApiErrorKind =
  | "billing" // 402: out of credits or another billing problem
  | "auth" // 401 / 403
  | "bad_request" // 400 / 422: something wrong with the request itself
  | "not_found" // 404: e.g. a model id this key can't use
  | "rate_limited"
  | "overloaded"
  | "server"
  | "timeout"
  | "connection"
  | "other";

/**
 * Errors that will fail the same way for every incident, so an eval run should
 * stop instead of working through the rest of the queue.
 */
export const FATAL_API_ERRORS: ReadonlySet<ApiErrorKind> = new Set(["billing", "auth", "bad_request", "not_found"]);

export interface TriageResult {
  incidentId: string;
  model: string;
  /** Prompt version used (absent for the baseline and pre-Phase-4 records). */
  prompt?: string;
  /** The Steadfast run the investigation was (tools v3 on). */
  runId?: string;
  outcome: Outcome;
  verdict: TriageVerdict | null;
  trace: TraceStep[];
  iterations: number;
  /** Investigation tool calls made (excludes submit_triage). */
  toolCalls: number;
  /** Input tokens are uncached input only: cache reads and writes are apart, as they're priced. */
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  durationMs: number;
  stopReason: string | null;
  /** Set when a budget limit ended the run. */
  budgetHit?: keyof Budget;
  apiErrorKind?: ApiErrorKind;
  error?: string;
}

// ---- Tools. Argument checks run in `parse`, so bad input goes straight back to
// the model as an error and the tool never runs. (An idempotent tool that throws
// is retried with backoff, which a bad argument doesn't deserve.) ----

const SUBMIT = "submit_triage";

/** What submit_triage answers once a triage is accepted. The loop can't end the run, so it asks the model to. */
export const SUBMITTED = "Triage recorded. The investigation is over: end your turn now, with no more tool calls.";

const LEVELS = ["DEBUG", "INFO", "WARN", "ERROR", "FATAL"] as const;

const SearchArgsSchema = z.object({
  query: z.string().optional(),
  service: z.string().optional(),
  level: z.enum(LEVELS).optional(),
  traceId: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
const ContextArgsSchema = z.object({
  line: z.number().int().min(1),
  before: z.number().int().min(0).max(50).optional(),
  after: z.number().int().min(0).max(50).optional(),
});
const TraceArgsSchema = z.object({ traceId: z.string() });
const NoArgsSchema = z.object({});

/**
 * A zod schema as a Standard Schema, with a check of its own after zod's. A
 * failing check is one issue, whose message goes to the model as it's written.
 */
function checked<T extends z.ZodType>(schema: T, check: (value: z.infer<T>) => string | null = () => null): StandardSchemaV1<unknown, z.infer<T>> {
  return {
    "~standard": {
      version: 1,
      vendor: "log-triage",
      validate(input: unknown) {
        const parsed = schema.safeParse(input);
        if (!parsed.success) {
          return {
            issues: parsed.error.issues.map((i) => ({ message: i.message, path: i.path.filter((p): p is string | number => typeof p !== "symbol") })),
          };
        }
        const problem = check(parsed.data);
        return problem === null ? { value: parsed.data } : { issues: [{ message: problem }] };
      },
    },
  };
}

/** Cited lines must exist, and the top hypothesis must cite something. */
function checkEvidence(verdict: TriageVerdict, lineCount: number): string | null {
  const missing = [...new Set(verdict.hypotheses.flatMap((h) => h.evidenceLines))].filter((n) => n > lineCount);
  if (missing.length) {
    return `evidenceLines cite lines that don't exist: ${missing.map((n) => `#${n}`).join(", ")} (the log has ${lineCount} lines)`;
  }
  if (verdict.hypotheses[0].evidenceLines.length === 0) {
    return "the top hypothesis cites no evidenceLines";
  }
  return null;
}

/** Time filters must read, and come in order. Checked before the search runs. */
function checkTimes(args: z.infer<typeof SearchArgsSchema>, logs: IncidentView["logs"]): string | null {
  try {
    const since = args.since !== undefined ? resolveTime(args.since, logs) : undefined;
    const until = args.until !== undefined ? resolveTime(args.until, logs) : undefined;
    if (since !== undefined && until !== undefined && since > until) return `since (${args.since}) is after until (${args.until})`;
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function capped(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output;
  return `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[output truncated at ${MAX_TOOL_OUTPUT_CHARS} chars — narrow the query or lower the limit]`;
}

/** The agent's tools over one incident's logs. Each is pure over the logs, so each is idempotent. */
export function triageTools(logs: IncidentView["logs"]) {
  return [
    tool({
      name: "list_services",
      description:
        "Overview of the incident window: each service's line count, error count, and time range. Call this first.",
      input: { type: "object", properties: {}, required: [], additionalProperties: false },
      parse: checked(NoArgsSchema),
      idempotent: true,
      run: async () => capped(listServices(logs)),
    }),
    tool({
      name: "search_logs",
      description:
        "Search log lines. Combine filters: query (case-insensitive substring of the message), service, level (returns that level and above: DEBUG<INFO<WARN<ERROR<FATAL), traceId, and a time range (since/until, inclusive: an ISO timestamp or HH:MM:SS). Returns the earliest matches first, capped by limit (default 25); narrow the time range to see later lines.",
      input: {
        type: "object",
        properties: {
          query: { type: "string" },
          service: { type: "string" },
          level: { type: "string", enum: [...LEVELS] },
          traceId: { type: "string" },
          since: { type: "string", description: "Only lines at or after this time (ISO timestamp or HH:MM:SS)." },
          until: { type: "string", description: "Only lines at or before this time (ISO timestamp or HH:MM:SS)." },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
        required: [],
        additionalProperties: false,
      },
      parse: checked(SearchArgsSchema, (args) => checkTimes(args, logs)),
      idempotent: true,
      run: async (args: z.infer<typeof SearchArgsSchema>) => capped(searchLogs(logs, args)),
    }),
    tool({
      name: "get_context",
      description: "Return the log lines immediately before and after a given line number (the #N id).",
      input: {
        type: "object",
        properties: {
          line: { type: "integer", minimum: 1 },
          before: { type: "integer", minimum: 0, maximum: 50 },
          after: { type: "integer", minimum: 0, maximum: 50 },
        },
        required: ["line"],
        additionalProperties: false,
      },
      parse: checked(ContextArgsSchema),
      idempotent: true,
      run: async (a: z.infer<typeof ContextArgsSchema>) => capped(getContext(logs, a.line, a.before, a.after)),
    }),
    tool({
      name: "correlate_trace",
      description: "Return every log line sharing a trace id, across all services, in order — follows one request's path.",
      input: {
        type: "object",
        properties: { traceId: { type: "string" } },
        required: ["traceId"],
        additionalProperties: false,
      },
      parse: checked(TraceArgsSchema),
      idempotent: true,
      run: async (a: z.infer<typeof TraceArgsSchema>) => capped(correlateTrace(logs, a.traceId)),
    }),
    tool({
      name: SUBMIT,
      description:
        "Submit your final triage. Call this once, when you can back your top hypothesis with cited evidence. Ends the investigation.",
      input: {
        type: "object",
        properties: {
          hypotheses: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                rootCause: { type: "string", enum: [...ROOT_CAUSE_CATEGORIES] },
                confidence: { type: "number", minimum: 0, maximum: 1 },
                evidenceLines: { type: "array", items: { type: "integer", minimum: 1 } },
                reasoning: { type: "string" },
              },
              required: ["rootCause", "confidence", "evidenceLines", "reasoning"],
              additionalProperties: false,
            },
          },
          recommendedAction: { type: "string" },
        },
        required: ["hypotheses", "recommendedAction"],
        additionalProperties: false,
      },
      parse: checked(TriageVerdict, (v) => checkEvidence(v, logs.length)),
      idempotent: true,
      // The verdict is the call's input, journaled with the response, so the
      // result only has to tell the model it's done.
      run: async () => SUBMITTED,
    }),
  ];
}

/** What a triage agent is built on: everything but the incident and the prompt. */
export interface TriageEnv {
  model: Model;
  persistence: Persistence;
  clock?: () => number;
  budget?: Partial<Budget>;
}

/** The triage agent for one incident, on Steadfast. Its name is `triage`. */
export function triageAgent(incident: IncidentView, prompt: string | undefined, env: TriageEnv): Agent {
  const budget: Budget = { ...DEFAULT_BUDGET, ...env.budget };
  return agent({
    name: "triage",
    model: env.model,
    system: getPrompt(prompt).system,
    tools: triageTools(incident.logs),
    budget: { maxSteps: budget.maxIterations, maxTokens: budget.maxTotalTokens, deadlineMs: budget.deadlineMs },
    persistence: env.persistence,
    ...(env.clock ? { clock: env.clock } : {}),
  });
}

/**
 * Claude, as log-triage calls it: prompt caching on, no refusal fallback, 16k
 * output tokens, one request per turn. With no effort chosen it sends the
 * model's own default, as leaving effort out did before: medium on Opus, high
 * on the others.
 */
export function claudeModel(client: AnthropicClient, model: string, effort: Effort | undefined): Model {
  return anthropicModel({
    client,
    model,
    effort: effort ?? (model.startsWith("claude-opus") ? "medium" : "high"),
    cache: true,
    // No fallback: it would quietly mix two models' answers into one model's score.
    fallbacks: false,
    stream: false,
    maxTokens: MAX_OUTPUT_TOKENS,
  });
}

export interface TriageOptions {
  model?: string;
  /** Prompt version id from src/prompts.ts (default: TRIAGE_PROMPT or DEFAULT_PROMPT). */
  prompt?: string;
  effort?: Effort;
  /** Anything with the SDK's beta.messages.create and .stream (default: a new Anthropic client). */
  client?: AnthropicClient;
  /** A Model in place of Claude, such as Steadfast's scripted model in tests. */
  stepModel?: Model;
  budget?: Partial<Budget>;
  /** Where the run's journal is kept (default: in memory). A run already in it resumes. */
  persistence?: Persistence;
  /** The run's id (default: the incident's). */
  runId?: string;
  /** Wall clock override, for the run's deadline and duration. */
  now?: () => number;
  /** Told the agent the run used, once it has finished, such as to record it. */
  onFinished?: (agent: Agent, runId: string) => Promise<void>;
}

/**
 * Run the triage agent against one incident view, as a Steadfast run. Pure w.r.t.
 * the incident: the loop never sees the ground-truth label (the caller passes an
 * IncidentView). A run already in `persistence` resumes from its journal, with no
 * model call made twice.
 *
 * Never throws for API or model failures — every way an investigation can end
 * is reported in `outcome`, so an eval run over many incidents keeps going.
 */
export async function triage(incident: IncidentView, opts: TriageOptions = {}): Promise<TriageResult> {
  const modelId = opts.model ?? DEFAULT_MODEL;
  const prompt = getPrompt(opts.prompt);
  const effort = opts.effort ?? DEFAULT_EFFORT;
  const runId = opts.runId ?? incident.id;
  const persistence = opts.persistence ?? inMemoryPersistence();
  const errors: unknown[] = [];
  // The SDK's own retries are off in the adapter: Steadfast retries, and journals each attempt.
  const base = opts.stepModel ?? claudeModel(opts.client ?? (new Anthropic() as unknown as AnthropicClient), modelId, effort);
  const a = triageAgent(incident, prompt.id, {
    model: watched(base, errors),
    persistence,
    ...(opts.now ? { clock: opts.now } : {}),
    ...(opts.budget ? { budget: opts.budget } : {}),
  });

  const system = createActorSystem();
  let report: RunReport;
  try {
    report = await startRun(system, a, runId, { input: prompt.firstMessage(incident) }).done;
  } finally {
    await system.terminate();
  }
  const timeline = await readRun(a, runId);
  await opts.onFinished?.(a, runId);
  return triageResult(timeline, report, {
    incidentId: incident.id,
    model: modelId,
    prompt: prompt.id,
    runId,
    // A run fails on its last error: earlier ones were retried past.
    apiError: errors.at(-1),
  });
}

/** The model, with each failure kept, so an api_error can say what kind it was. */
function watched(model: Model, errors: unknown[]): Model {
  return {
    name: model.name,
    async call(request, options) {
      try {
        return await model.call(request, options);
      } catch (err) {
        errors.push(err);
        throw err;
      }
    },
  };
}

const BUDGET_HIT: Partial<Record<RunOutcome, keyof Budget>> = {
  stepsExceeded: "maxIterations",
  tokensExceeded: "maxTotalTokens",
  deadlineExceeded: "deadlineMs",
};

export interface ResultContext {
  incidentId: string;
  model: string;
  prompt: string;
  runId: string;
  /** The last error the model threw, when the run failed. */
  apiError?: unknown;
}

/**
 * A finished Steadfast run as a TriageResult: the trace, the first verdict that
 * was accepted, the usage and how it ended. Pure over the journal, so a run read
 * back later, or replayed, gives the same result.
 */
export function triageResult(timeline: RunTimeline, report: Pick<RunReport, "outcome" | "text" | "usage">, ctx: ResultContext): TriageResult {
  const trace: TraceStep[] = [];
  let verdict: TriageVerdict | null = null;
  let toolCalls = 0;
  let iterations = 0;
  let stopReason: string | null = null;
  for (const step of timeline.steps) {
    if (step.response) {
      iterations += 1;
      stopReason = step.response.stop;
    }
    for (const call of step.tools) {
      if (!call.result) continue;
      const output = call.result.ok
        ? typeof call.result.output === "string"
          ? call.result.output
          : JSON.stringify(call.result.output)
        : call.result.error;
      trace.push({ tool: call.name, input: call.input, output, ...(call.result.ok ? {} : { isError: true }) });
      if (call.name === SUBMIT) {
        // The first triage accepted is the one that counts, as before.
        if (call.result.ok && verdict === null) verdict = TriageVerdict.parse(call.input);
      } else {
        toolCalls += 1;
      }
    }
  }

  const u = report.usage;
  const cacheReadTokens = u.cacheReadTokens ?? 0;
  const cacheWriteTokens = u.cacheWriteTokens ?? 0;
  const { events } = timeline;
  const startedAt = timeline.state.startedAt;
  const endedAt = events.length ? events[events.length - 1].timestamp : startedAt;

  const result: TriageResult = {
    incidentId: ctx.incidentId,
    model: ctx.model,
    prompt: ctx.prompt,
    runId: ctx.runId,
    outcome: "no_verdict",
    verdict,
    trace,
    iterations,
    toolCalls,
    // Steadfast counts cache reads and writes inside input, so they come out of it here.
    usage: { inputTokens: u.inputTokens - cacheReadTokens - cacheWriteTokens, outputTokens: u.outputTokens, cacheReadTokens, cacheWriteTokens },
    durationMs: Math.max(0, endedAt - startedAt),
    stopReason,
  };

  const budgetHit = BUDGET_HIT[report.outcome];
  if (budgetHit) result.budgetHit = budgetHit;
  if (verdict) {
    result.outcome = "submitted";
    return result;
  }
  switch (report.outcome) {
    case "refused":
      result.outcome = "refused";
      result.error = "model refused";
      break;
    case "failed":
    case "cancelled":
      result.outcome = "api_error";
      result.apiErrorKind = ctx.apiError === undefined ? "other" : classifyApiError(ctx.apiError);
      result.error = `API error (${result.apiErrorKind}): ${report.text}`;
      break;
    case "maxOutputTokens":
      result.error = "the reply hit the output limit without submitting a triage";
      break;
    case "completed":
      result.error = "agent stopped without submitting a triage";
      break;
    default:
      result.outcome = "budget_exhausted";
      result.error = `budget exhausted (${budgetHit}) without a valid triage`;
  }
  return result;
}

/**
 * Failures Steadfast has already retried (with backoff) or that retrying can't
 * fix. The adapter keeps the SDK's error as its ModelError's cause. The kind lets
 * an eval run tell "rate limited, rerun later" from "bug".
 */
export function classifyApiError(err: unknown): ApiErrorKind {
  const cause = err instanceof Error && err.cause !== undefined ? err.cause : err;
  if (cause instanceof Anthropic.APIConnectionTimeoutError) return "timeout";
  if (cause instanceof Anthropic.APIConnectionError) return "connection";
  if (!(cause instanceof Anthropic.APIError)) return "other";
  // Prefer the API's error type; fall back to the status code.
  if (cause.type === "billing_error" || cause.status === 402) return "billing";
  if (cause instanceof Anthropic.RateLimitError) return "rate_limited";
  if (cause instanceof Anthropic.AuthenticationError || cause instanceof Anthropic.PermissionDeniedError) return "auth";
  if (cause instanceof Anthropic.NotFoundError) return "not_found";
  if (cause instanceof Anthropic.BadRequestError || cause instanceof Anthropic.UnprocessableEntityError) return "bad_request";
  if (cause.type === "overloaded_error" || cause.status === 529) return "overloaded";
  if ((cause.status ?? 0) >= 500) return "server";
  return "other";
}
