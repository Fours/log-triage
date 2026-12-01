import "../src/env.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { report } from "@kylewillett/steadfast/evals";
import { DEFAULT_EFFORT, DEFAULT_MODEL, type Effort } from "../src/agent.js";
import { loadReplayCases, misses, replayCases } from "../src/eval/replay.js";
import type { RunConfig } from "../src/eval/report.js";
import { loadDataset, runEval } from "../src/eval/runner.js";

/**
 * Run the agent over the labeled dataset and score it. See src/eval/runner.ts
 * for what a run writes.
 *
 *   npm run eval -- --baseline                       # free keyword baseline
 *   npm run eval -- --model claude-haiku-5-5 --limit 5
 *   npm run eval -- --effort high --concurrency 6
 *   npm run eval -- --prompt v2                      # a prompt version from src/prompts.ts
 *   npm run eval -- --prompt v2 --test               # the held-out test set (incidents/test)
 *   npm run eval -- --run-id <id> --resume           # continue an interrupted run
 *   npm run eval -- --replay <runId>                 # replay a run's recordings against the code as it is (free)
 *   npm run eval -- --replay <runId> --rehearse      # ...and rehearse each under faults from 200 seeds (free)
 *   npm run eval -- --replay <runId> --rehearse --seeds 50 --ids ht-001,ht-002
 *
 * Exits 1 if the run is incomplete (stopped early or some incidents failed), or
 * if a replay leaves a recording or a seed fails.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const { values: args } = parseArgs({
  options: {
    model: { type: "string" },
    prompt: { type: "string" },
    test: { type: "boolean", default: false },
    effort: { type: "string" },
    baseline: { type: "boolean", default: false },
    dataset: { type: "string", default: "incidents/generated" },
    ids: { type: "string" },
    difficulty: { type: "string" },
    limit: { type: "string" },
    concurrency: { type: "string", default: "4" },
    "run-id": { type: "string" },
    resume: { type: "boolean", default: false },
    replay: { type: "string" },
    rehearse: { type: "boolean", default: false },
    seeds: { type: "string", default: "200" },
  },
});

if (args.replay) {
  try {
    process.exit((await replay(args.replay)) ? 0 : 1);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

/** Replays (and rehearses) a run's recordings, prints Steadfast's report, and says whether every case held. */
async function replay(runId: string): Promise<boolean> {
  const runDir = resolve(root, "results/runs", runId);
  const config = JSON.parse(readFileSync(resolve(runDir, "config.json"), "utf8")) as RunConfig;
  const { incidents } = loadDataset(resolve(root, config.dataset.dir));
  const wanted = args.ids ? new Set(args.ids.split(",")) : null;
  const cases = loadReplayCases(runDir, incidents).filter((c) => !wanted || wanted.has(c.name));
  const count = Number(args.seeds);
  if (!Number.isInteger(count) || count < 1) throw new Error(`--seeds must be a positive integer, got ${args.seeds}`);
  const rehearse = args.rehearse ? { seeds: { from: 1, count } } : undefined;
  console.log(`Replaying ${cases.length} recording(s) from ${runId}${rehearse ? `, each rehearsed under ${count} seeds` : ""}. No model calls.\n`);
  const started = performance.now();
  const results = await replayCases(cases, rehearse);
  console.log(report(results));
  console.log(`(${((performance.now() - started) / 1000).toFixed(1)}s)`);
  return misses(results).length === 0;
}

try {
  const outcome = await runEval({
    root,
    resultsDir: resolve(root, "results"),
    datasetDir: resolve(root, args.test ? "incidents/test" : args.dataset!),
    model: args.model ?? DEFAULT_MODEL,
    prompt: args.prompt,
    effort: (args.effort as Effort | undefined) ?? DEFAULT_EFFORT ?? null,
    baseline: args.baseline,
    ids: args.ids?.split(","),
    difficulty: args.difficulty,
    limit: args.limit ? Number(args.limit) : undefined,
    concurrency: Math.max(1, Number(args.concurrency)),
    runId: args["run-id"],
    resume: args.resume,
  });
  process.exit(outcome.complete ? 0 : 1);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
