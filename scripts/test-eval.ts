import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";
import { badRequest, callTool, faultyModel, say, scriptedModel } from "@kylewillett/steadfast/testkit";
import { triage, type ApiErrorKind, type TriageResult } from "../src/agent.js";
import { loadReplayCases, misses, replayCase, replayCases } from "../src/eval/replay.js";
import { baselineTriage } from "../src/eval/baseline.js";
import { costUsd } from "../src/eval/pricing.js";
import { renderLeaderboard, renderRunReport, type RunConfig } from "../src/eval/report.js";
import { datasetTagFor, loadDataset, nextRunId, runEval, writeLeaderboard, type TriageFn } from "../src/eval/runner.js";
import { DATASETS, generateDatasetFor, incidentFileContents } from "../src/generator/index.js";
import { buildManifest } from "../src/generator/manifest.js";
import { calibration, percentile, scoreIncident, summarize, type IncidentScore } from "../src/eval/score.js";
import { bootstrapMean, pairedDiff } from "../src/eval/stats.js";
import { loadIncident } from "../src/tools.js";
import { Incident, toIncidentView, type Hypothesis, type RootCauseCategory } from "../src/types.js";

/** Scorer, aggregation and report checks — no API key. Run: npm run test:eval */

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const incident = Incident.parse({
  id: "t-1",
  title: "t",
  alert: "a",
  services: ["s"],
  logs: Array.from({ length: 20 }, (_, i) => ({ n: i + 1, ts: "2026-01-01T00:00:00Z", service: "s", level: "INFO", msg: `line ${i + 1}` })),
  label: {
    rootCause: "config_error",
    acceptableCauses: ["bad_deploy"],
    evidenceLines: [3, 4, 5, 6],
    herringLines: [10, 11],
    explanation: "x",
    difficulty: "hard",
  },
});

const hyp = (rootCause: RootCauseCategory, evidenceLines: number[], confidence = 0.7): Hypothesis => ({ rootCause, confidence, evidenceLines, reasoning: "r" });
function result(hypotheses: Hypothesis[] | null, extra: Partial<TriageResult> = {}): TriageResult {
  return {
    incidentId: "t-1",
    model: "claude-opus-5-5",
    outcome: hypotheses ? "submitted" : "budget_exhausted",
    verdict: hypotheses ? { hypotheses, recommendedAction: "x" } : null,
    trace: [],
    iterations: 3,
    toolCalls: 4,
    usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 },
    durationMs: 5000,
    stopReason: "tool_use",
    ...extra,
  };
}

console.log("Scorer");

check("exact top-1 with evidence precision and recall", () => {
  const s = scoreIncident(incident, result([hyp("config_error", [3, 4, 9])]));
  assert.ok(s.top1 && s.top1Lenient && s.top3);
  assert.equal(s.rank, 1);
  assert.equal(s.evidence.correct, 2);
  assert.equal(s.evidence.precision, 2 / 3);
  assert.equal(s.evidence.recall, 2 / 4);
  assert.ok(Math.abs(s.evidence.f1 - (2 * (2 / 3) * 0.5) / (2 / 3 + 0.5)) < 1e-12);
});

check("an acceptable alternative scores lenient but not exact; true cause second is top-3 rank 2", () => {
  const s = scoreIncident(incident, result([hyp("bad_deploy", [3]), hyp("config_error", [4])]));
  assert.ok(!s.top1 && s.top1Lenient && s.top3);
  assert.equal(s.rank, 2);
});

check("true cause fourth is outside top-3", () => {
  const s = scoreIncident(incident, result([hyp("external_outage", [1]), hyp("bad_deploy", [1]), hyp("data_integrity", [1]), hyp("config_error", [3])]));
  assert.ok(!s.top3);
  assert.equal(s.rank, 4);
});

check("evidence is scored on the top hypothesis; herrings counted across all hypotheses", () => {
  const s = scoreIncident(incident, result([hyp("config_error", [10, 3]), hyp("bad_deploy", [11, 4])]));
  assert.equal(s.evidence.cited, 2);
  assert.equal(s.evidence.correct, 1);
  assert.equal(s.herringsCited, 2);
});

check("no verdict scores as wrong with zero evidence, keeping the outcome", () => {
  const s = scoreIncident(incident, result(null));
  assert.ok(!s.top1 && !s.top1Lenient && !s.top3);
  assert.equal(s.predicted, null);
  assert.equal(s.confidence, null);
  assert.equal(s.outcome, "budget_exhausted");
  assert.deepEqual([s.evidence.precision, s.evidence.recall, s.evidence.f1], [0, 0, 0]);
});

check("cost uses per-model pricing, including cache reads and writes", () => {
  // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write per MTok.
  assert.equal(costUsd("claude-opus-5-5", { inputTokens: 1e6, outputTokens: 1e5, cacheReadTokens: 1e6, cacheWriteTokens: 0 }), 4 + 2 + 0.2);
  assert.equal(costUsd("claude-opus-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1e6 }), 5);
  assert.equal(costUsd("baseline:keywords", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);
  assert.equal(scoreIncident(incident, result([hyp("config_error", [3])])).costUsd, 6.2);
});

console.log("\nAggregation");

const fakeScore = (top1: boolean, confidence: number | null, extra: Partial<IncidentScore> = {}): IncidentScore => ({
  ...scoreIncident(incident, result([hyp("config_error", [3])])),
  top1,
  top1Lenient: top1,
  confidence,
  ...extra,
});

check("calibration: a perfectly calibrated set has ECE 0; overconfidence shows up", () => {
  const calibrated = [fakeScore(true, 0.9), fakeScore(true, 0.9), fakeScore(true, 0.5), fakeScore(false, 0.5)];
  // bin 0.8–1.0: conf 0.9, acc 1.0 → gap 0.1 (n=2); bin 0.4–0.6: conf 0.5, acc 0.5 → 0
  assert.ok(Math.abs(calibration(calibrated).ece - 0.05) < 1e-12);
  const perfect = [fakeScore(true, 1), fakeScore(false, 0)];
  assert.equal(calibration(perfect).ece, 0);
  assert.equal(calibration(perfect).brier, 0);
  const over = calibration([fakeScore(false, 0.95), fakeScore(false, 0.85)]);
  assert.ok(over.ece > 0.85);
  assert.equal(over.confidentlyWrong, 2);
});

check("calibration ignores incidents without a verdict; confidence 1.0 lands in the top bin", () => {
  const c = calibration([fakeScore(true, 1), fakeScore(false, null)]);
  assert.equal(c.bins.at(-1)!.n, 1);
  assert.equal(c.bins.reduce((a, b) => a + b.n, 0), 1);
});

check("percentile uses nearest-rank", () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.equal(percentile([], 50), 0);
});

check("summary: rates over all incidents, outcome counts, confusion with 'none'", () => {
  const scores = [
    scoreIncident(incident, result([hyp("config_error", [3, 4])])),
    scoreIncident(incident, result([hyp("bad_deploy", [3])])),
    scoreIncident(incident, result(null)),
  ];
  const s = summarize(scores);
  assert.equal(s.n, 3);
  assert.equal(s.overall.top1, 1 / 3);
  assert.equal(s.overall.top1Lenient, 2 / 3);
  assert.equal(s.outcomes.submitted, 2);
  assert.equal(s.outcomes.budget_exhausted, 1);
  assert.deepEqual(s.confusion.config_error, { config_error: 1, bad_deploy: 1, none: 1 });
  assert.equal(s.byDifficulty.hard.n, 3);
  assert.equal(s.cost.totalUsd, 6.2 * 3);
});

check("concurrent faults: secondaryCited counts them anywhere in the verdict; absent when there's none", () => {
  const withSecond = { ...incident, label: { ...incident.label, secondaryLines: [10, 11] } };
  const s = scoreIncident(withSecond, result([hyp("config_error", [3, 10]), hyp("bad_deploy", [11, 12])]));
  assert.equal(s.secondaryCited, 2);
  assert.ok(s.evidence.precision < 1, "a cited secondary line costs precision");
  const plain = scoreIncident(incident, result([hyp("config_error", [3])]));
  assert.equal(plain.secondaryCited, undefined);
  assert.ok(!("secondaryCited" in JSON.parse(JSON.stringify(plain))), "old records stay byte-identical");
});

check("summary and report gain a concurrent-incidents line only when a run had one", () => {
  const withSecond = { ...incident, label: { ...incident.label, secondaryLines: [10] } };
  const mixed = [scoreIncident(withSecond, result([hyp("config_error", [10])])), scoreIncident(incident, result([hyp("config_error", [3])]))];
  const s = summarize(mixed);
  assert.deepEqual(s.secondary, { incidents: 1, meanCited: 1, incidentsCitingAny: 1 });
  const plain = summarize([scoreIncident(incident, result([hyp("config_error", [3])]))]);
  assert.equal(plain.secondary, undefined);
  assert.ok(!("secondary" in JSON.parse(JSON.stringify(plain))));
  const cfg: RunConfig = { runId: "r", model: "m", effort: null, dataset: { dir: "d", generatorVersion: 2, seed: "s", incidents: 2 }, budget: null, concurrency: 1, git: { commit: "c", dirty: false }, startedAt: "", finishedAt: "" };
  assert.match(renderRunReport(cfg, s, mixed), /Concurrent incidents: 1 incidents/);
  assert.doesNotMatch(renderRunReport(cfg, plain, []), /Concurrent incidents/);
});

check("summary cost is null when any run is unpriced", () => {
  const s = summarize([scoreIncident(incident, result([hyp("config_error", [3])], { model: "baseline:keywords" }))]);
  assert.equal(s.cost.totalUsd, null);
});

console.log("\nUncertainty");

check("bootstrap intervals are seeded, contain the mean, and collapse when every incident agrees", () => {
  const xs = Array.from({ length: 48 }, (_, i) => Number(i % 8 !== 0)); // 42/48 right
  const iv = bootstrapMean(xs);
  assert.deepEqual(bootstrapMean(xs), iv, "same seed, same interval");
  assert.ok(iv[0] < 42 / 48 && 42 / 48 < iv[1]);
  assert.ok(iv[1] - iv[0] > 0.1 && iv[1] - iv[0] < 0.25, `width ${iv[1] - iv[0]}`);
  assert.deepEqual(bootstrapMean(Array(48).fill(1)), [1, 1]);
});

check("paired comparison: zero for a run against itself; pairs by incident id; flags a clear gain", () => {
  const mk = (id: string, top1: boolean, precision: number) =>
    ({ ...fakeScore(top1, 0.9), incidentId: id, evidence: { cited: 2, correct: 1, precision, recall: 1, f1: 0 }, costUsd: 0.01 }) as IncidentScore;
  const a = Array.from({ length: 40 }, (_, i) => mk(`i${i}`, i % 2 === 0, 0.5));
  const self = pairedDiff(a, a);
  for (const d of self) assert.equal(d.diff, 0, d.metric);
  const b = [...a].reverse().map((s) => ({ ...s, evidence: { ...s.evidence, precision: 0.9 } }));
  const diffs = Object.fromEntries(pairedDiff(a, b).map((d) => [d.metric, d]));
  assert.equal(diffs.top1.diff, 0, "reversed order still pairs by id");
  assert.ok(Math.abs(diffs.evidencePrecision.diff - 0.4) < 1e-9);
  assert.ok(diffs.evidencePrecision.significant);
  assert.ok(!diffs.top1.significant);
  assert.throws(() => pairedDiff(a, [mk("other", true, 1)]), /share no incidents/);
});

check("paired comparison reports herrings cited, per incident, and flags a model that cites more of them", () => {
  const mk = (id: string, herringsCited: number) => ({ ...fakeScore(true, 0.9), incidentId: id, costUsd: 0.01, herringsCited }) as IncidentScore;
  const a = Array.from({ length: 40 }, (_, i) => mk(`i${i}`, i % 4 === 0 ? 1 : 0));
  const b = a.map((s) => ({ ...s, herringsCited: s.herringsCited + 2 }));
  const d = pairedDiff(a, b).find((x) => x.metric === "herringsCited")!;
  assert.ok(d, "herringsCited is a paired metric");
  assert.equal(d.diff, 2);
  assert.ok(d.significant);
  const self = pairedDiff(a, a).find((x) => x.metric === "herringsCited")!;
  assert.equal(self.diff, 0);
});

check("summaries carry intervals and reports print them", () => {
  const scores = [scoreIncident(incident, result([hyp("config_error", [3, 4])])), scoreIncident(incident, result([hyp("bad_deploy", [3])]))];
  const s = summarize(scores);
  assert.ok(s.intervals && s.intervals.top1[0] <= 0.5 && s.intervals.top1[1] >= 0.5);
  assert.ok(s.intervals.meanUsd);
});

console.log("\nReports and baseline");

const config: RunConfig = {
  runId: "r1",
  model: "claude-opus-5-5",
  effort: null,
  dataset: { dir: "incidents/generated", generatorVersion: 1, seed: "s", incidents: 1 },
  budget: null,
  concurrency: 1,
  git: { commit: "abc", dirty: false },
  startedAt: "",
  finishedAt: "",
};

check("run report and leaderboard render every section", () => {
  const scores = [scoreIncident(incident, result([hyp("bad_deploy", [3])]))];
  const md = renderRunReport(config, summarize(scores), scores);
  for (const h of ["## Headline", "## By difficulty", "## By root cause", "## Calibration", "## Confusion matrix", "## Misses (1)"]) assert.ok(md.includes(h), h);
  const board = renderLeaderboard([{ config, summary: summarize(scores) }]);
  assert.ok(board.includes("[r1](runs/r1/report.md)"));
});

check("baseline produces a scoreable verdict for every generated incident from the view alone", () => {
  for (const { incident: inc } of generateDatasetFor(DATASETS.dev)) {
    const r = baselineTriage(toIncidentView(inc));
    assert.equal(r.outcome, "submitted", inc.id);
    for (const h of r.verdict!.hypotheses) for (const n of h.evidenceLines) assert.ok(n >= 1 && n <= inc.logs.length);
  }
});

check("the hand-built sample still loads and scores (labels from before Phase 3 get defaults)", () => {
  const sample = loadIncident(resolve(here, "../incidents/sample-001-payment-timeout.json"));
  assert.deepEqual(sample.label.herringLines, []);
  const s = scoreIncident(sample, baselineTriage(toIncidentView(sample)));
  assert.equal(s.truth, "dependency_timeout");
});

console.log("\nRunner (fake agent, temp results dir)");

async function checkAsync(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const root = resolve(here, "..");
const datasetDir = resolve(root, "incidents/generated");
const ids = ["gen-001", "gen-002", "gen-003", "gen-004", "gen-005", "gen-006", "gen-007", "gen-008"];

/** A fake agent: answers like the baseline, but fails with `kind` on the calls listed in `failOn` (1-based). */
function fakeAgent(failOn: number[] = [], kind: ApiErrorKind = "billing") {
  let calls = 0;
  const fn: TriageFn = async (view) => {
    const call = ++calls;
    await new Promise((r) => setTimeout(r, 5));
    if (failOn.includes(call)) {
      return { ...baselineTriage(view), model: "claude-opus-5-5", outcome: "api_error", verdict: null, apiErrorKind: kind, error: `API error (${kind})` };
    }
    return { ...baselineTriage(view), model: "claude-opus-5-5" };
  };
  return { fn, calls: () => calls };
}

const tmp = mkdtempSync(join(tmpdir(), "log-triage-eval-"));
const base = { root, resultsDir: tmp, datasetDir, model: "claude-opus-5-5", effort: null, ids, log: () => {} };
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

try {
  await checkAsync("out of credits: stops pulling incidents, marks the run incomplete, keeps it off the leaderboard", async () => {
    const agent = fakeAgent([3]);
    const out = await runEval({ ...base, runId: "billing", concurrency: 1, triageFn: agent.fn });
    assert.equal(agent.calls(), 3, "no incidents started after the fatal error");
    assert.equal(out.complete, false);
    assert.equal(out.stoppedBy?.kind, "billing");
    assert.equal(out.pending.length, 6);
    assert.equal(out.summary.n, 2, "summary covers only finished incidents");
    assert.equal(readJson(join(out.runDir, "config.json")).status, "incomplete");
    assert.match(readFileSync(join(out.runDir, "report.md"), "utf8"), /Incomplete run/);
    assert.ok(!readFileSync(join(tmp, "README.md"), "utf8").includes("billing"));
  });

  await checkAsync("resume after topping up: finished incidents are kept, the failed one is retried, run completes", async () => {
    const agent = fakeAgent();
    const out = await runEval({ ...base, runId: "billing", concurrency: 1, resume: true, triageFn: agent.fn });
    assert.equal(agent.calls(), 6);
    assert.equal(out.complete, true);
    assert.equal(out.summary.n, 8);
    const config = readJson(join(out.runDir, "config.json"));
    assert.equal(config.status, "complete");
    assert.equal(config.stoppedBy, undefined);
    assert.ok(!readFileSync(join(out.runDir, "report.md"), "utf8").includes("Incomplete"));
    assert.ok(readFileSync(join(tmp, "README.md"), "utf8").includes("[billing]"));
  });

  await checkAsync("with concurrency, in-flight incidents finish but nothing new starts after a fatal error", async () => {
    const agent = fakeAgent([1]);
    const out = await runEval({ ...base, runId: "parallel", concurrency: 4, triageFn: agent.fn });
    assert.ok(agent.calls() <= 4, `${agent.calls()} calls`);
    assert.equal(out.stoppedBy?.kind, "billing");
    assert.equal(out.pending.length, 8 - (agent.calls() - 1));
  });

  await checkAsync("a transient error (rate limited after retries) doesn't stop the run, but leaves it incomplete", async () => {
    const agent = fakeAgent([2], "rate_limited");
    const out = await runEval({ ...base, runId: "transient", concurrency: 1, triageFn: agent.fn });
    assert.equal(agent.calls(), 8);
    assert.equal(out.stoppedBy, undefined);
    assert.equal(out.complete, false);
    assert.deepEqual(out.pending, ["gen-002"]);
  });

  await checkAsync("auth, bad-request and unknown-model errors also stop the run", async () => {
    for (const kind of ["auth", "bad_request", "not_found"] as const) {
      const agent = fakeAgent([1], kind);
      const out = await runEval({ ...base, runId: `fatal-${kind}`, concurrency: 1, triageFn: agent.fn });
      assert.equal(agent.calls(), 1, kind);
      assert.equal(out.stoppedBy?.kind, kind);
    }
  });

  await checkAsync("an existing run needs --resume; runs from before `status` existed count as complete", async () => {
    await assert.rejects(runEval({ ...base, runId: "billing", concurrency: 1, triageFn: fakeAgent().fn }), /already exists/);
    const legacy = join(tmp, "runs", "transient", "config.json");
    const cfg = readJson(legacy);
    delete cfg.status;
    writeFileSync(legacy, JSON.stringify(cfg));
    writeLeaderboard(tmp);
    assert.ok(readFileSync(join(tmp, "README.md"), "utf8").includes("[transient]"));
  });
  await checkAsync("prompt version and dataset are recorded; resuming with a different prompt is refused; leaderboard splits dev and test", async () => {
    let seen: string | undefined;
    const fn: TriageFn = async (view, o) => ((seen = o.prompt), { ...baselineTriage(view), model: "claude-opus-5-5", prompt: o.prompt });
    const dev = await runEval({ ...base, runId: "v2-dev", prompt: "v2", concurrency: 2, triageFn: fn });
    assert.equal(seen, "v2");
    assert.equal(readJson(join(dev.runDir, "config.json")).prompt, "v2");
    assert.match(readFileSync(join(dev.runDir, "report.md"), "utf8"), /prompt \*\*v2\*\*/);
    await assert.rejects(runEval({ ...base, runId: "v2-dev", prompt: "v1", resume: true, concurrency: 1, triageFn: fn }), /prompt v2, not v1/);
    await assert.rejects(runEval({ ...base, runId: "bad", prompt: "nope", concurrency: 1, triageFn: fn }), /Unknown prompt version/);

    const test = await runEval({ ...base, datasetDir: resolve(root, "incidents/test"), ids: ["test-001", "test-002"], prompt: "v2", concurrency: 1, triageFn: fn });
    assert.match(test.runId, /_claude-opus-5-5_v2_test$/, "test-set runs are tagged");
    // A run from before prompts were versioned has no `prompt` field: it used v1.
    const legacy = join(tmp, "runs", "transient", "config.json");
    const { prompt: _, ...unversioned } = readJson(legacy);
    writeFileSync(legacy, JSON.stringify(unversioned));
    writeLeaderboard(tmp);
    const board = readFileSync(join(tmp, "README.md"), "utf8");
    const devAt = board.indexOf("## Dev set"), testAt = board.indexOf("## Held-out test set");
    assert.ok(devAt >= 0 && testAt > devAt);
    assert.ok(board.indexOf("[v2-dev]") < testAt && board.indexOf(`[${test.runId}]`) > testAt);
    assert.match(board, /\| \[transient\]\(runs\/transient\/report.md\) \| claude-opus-5-5 \| v1 \|/, "unversioned runs show v1");
  });
  await checkAsync("generator v2 sets: run ids tagged v2-test, their own leaderboard table; missing or stale files are caught", async () => {
    assert.equal(datasetTagFor("incidents/generated"), null);
    assert.equal(datasetTagFor("incidents/test"), "test");
    assert.equal(datasetTagFor("incidents/v2/test"), "v2-test");
    assert.equal(datasetTagFor("incidents/v2/dev"), "v2-dev");

    // v2 sets aren't committed, so build one in a temp repo root the way `npm run generate -- --v2 --test` would.
    const root2 = join(tmp, "repo");
    const dir = join(root2, DATASETS.v2Test.dir);
    mkdirSync(dir, { recursive: true });
    const set = generateDatasetFor(DATASETS.v2Test).slice(0, 3);
    for (const { incident: inc } of set) writeFileSync(join(dir, `${inc.id}.json`), incidentFileContents(inc));
    const manifest = buildManifest(set, { version: 2, seed: DATASETS.v2Test.seed, idPrefix: "ht", topologyShift: 2, hashes: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));

    const fn: TriageFn = async (view) => ({ ...baselineTriage(view), model: "claude-opus-5-5" });
    const out = await runEval({ ...base, root: root2, datasetDir: dir, ids: undefined, concurrency: 1, triageFn: fn });
    assert.match(out.runId, /_claude-opus-5-5_v3_v2-test$/);
    assert.equal(readJson(join(out.runDir, "config.json")).dataset.dir, "incidents/v2/test");
    const board = readFileSync(join(tmp, "README.md"), "utf8");
    const at = board.indexOf("## Harder held-out test set, generator v2");
    assert.ok(at > board.indexOf("## Held-out test set"), "v2 table comes after the v1 tables");
    assert.ok(board.indexOf(`[${out.runId}]`) > at);

    // A stale file (edited after generation) and a missing one both fail loudly, naming the fix.
    const first = join(dir, `${set[0].incident.id}.json`);
    writeFileSync(first, incidentFileContents({ ...set[0].incident, title: "edited" }));
    assert.throws(() => loadDataset(dir), /doesn't match its manifest hash.*--v2 --test/);
    rmSync(first);
    assert.throws(() => loadDataset(dir), /missing.*npm run generate -- --v2 --test/);
  });

  console.log("\nRunner, replay and rehearsal on Steadfast (scripted model, temp results dir)");

  /**
   * The agent on Steadfast with a scripted model that investigates as a real one
   * might: an overview, a search, then the baseline's verdict, then a closing
   * turn. Call ids are unique within a run, as a real model's are. `fail` makes
   * the listed calls (1-based, across incidents) fail at their first model call.
   */
  function steadfastAgent(fail: number[] = []) {
    let calls = 0;
    const fn: TriageFn = (view, o) => {
      const call = ++calls;
      const scripted = scriptedModel([
        callTool("list_services", {}, { id: "toolu_1" }),
        callTool("search_logs", { level: "ERROR", limit: 5 }, { id: "toolu_2" }),
        callTool("submit_triage", baselineTriage(view).verdict, { id: "toolu_3" }),
        say("Done."),
      ]);
      // A bad request isn't retried, so the run ends failed.
      const stepModel = fail.includes(call) ? faultyModel(scripted, { step: 1, fail: [badRequest()] }) : scripted;
      return triage(view, { ...o, stepModel });
    };
    return { fn, calls: () => calls };
  }
  const three = ["gen-001", "gen-002", "gen-003"];
  const { incidents: dev } = loadDataset(datasetDir, { ids: three });

  await checkAsync("a live eval journals each incident in runs.db and records its run; resuming retries a failed one as a new run", async () => {
    const first = await runEval({ ...base, ids: three, runId: "steadfast", concurrency: 1, triageFn: steadfastAgent([2]).fn });
    assert.equal(first.complete, false);
    assert.deepEqual(first.pending, ["gen-002"]);
    assert.ok(existsSync(join(first.runDir, "runs.db")));
    const config = readJson(join(first.runDir, "config.json"));
    assert.equal(config.runtime, "steadfast");
    assert.equal(config.tools, 3);
    assert.equal(readJson(join(first.runDir, "incidents", "gen-002.json")).result.runId, "gen-002");

    const second = await runEval({ ...base, ids: three, runId: "steadfast", concurrency: 1, resume: true, triageFn: steadfastAgent().fn });
    assert.equal(second.complete, true);
    // gen-002's first run ended failed, which is final under its id: the retry is a new run.
    assert.equal(readJson(join(second.runDir, "incidents", "gen-002.json")).result.runId, "gen-002-r2");
    for (const id of three) assert.ok(existsSync(join(second.runDir, "recordings", `${id}.json`)), id);
  });

  await checkAsync("run ids: an incident's own id, then -r2, -r3… after API errors", async () => {
    const failed = (runId?: string) => ({ outcome: "api_error", runId }) as TriageResult;
    assert.equal(nextRunId("ht-001", undefined), "ht-001");
    assert.equal(nextRunId("ht-001", { outcome: "submitted", runId: "ht-001" } as TriageResult), "ht-001");
    assert.equal(nextRunId("ht-001", failed("ht-001")), "ht-001-r2");
    assert.equal(nextRunId("ht-001", failed("ht-001-r2")), "ht-001-r3");
    assert.equal(nextRunId("ht-001", failed(undefined)), "ht-001-r2");
  });

  const runDir = join(tmp, "runs", "steadfast");

  await checkAsync("replay: every recording replays to a match with no model calls, and scores as the live run did", async () => {
    const results = await replayCases(loadReplayCases(runDir, dev));
    assert.deepEqual(misses(results), []);
    for (const c of results.cases) {
      const live = readJson(join(runDir, "incidents", `${c.name}.json`)).score as IncidentScore;
      assert.equal(c.outcome.kind, "matched", c.name);
      assert.equal(c.scores?.top1, live.top1, c.name);
      assert.equal(c.scores?.evidencePrecision, live.evidence.precision, c.name);
      assert.equal(c.scores?.herringsCited, live.herringsCited, c.name);
    }
  });

  await checkAsync("replay: an incident whose logs changed leaves its recording where a tool first returns something else", async () => {
    const [inc] = dev;
    const recording = readJson(join(runDir, "recordings", `${inc.id}.json`));
    const changed = { ...inc, logs: inc.logs.map((l) => (l.level === "ERROR" ? { ...l, msg: `${l.msg} (reworded)` } : l)) };
    const results = await replayCases([replayCase(changed, recording, { model: "claude-opus-5-5", prompt: "v3" })]);
    const [c] = results.cases;
    assert.equal(c.outcome.kind, "diverged");
    if (c.outcome.kind !== "diverged") return;
    assert.equal(c.outcome.reason.kind, "toolResult");
    assert.match(c.outcome.reason.message, /search_logs returned a different result/);
    assert.deepEqual(misses(results), [inc.id]);
  });

  await checkAsync("rehearsal: every recording holds under faults from 30 seeds", async () => {
    const results = await replayCases(loadReplayCases(runDir, dev), { seeds: { from: 1, count: 30 } });
    assert.deepEqual(misses(results), []);
    for (const c of results.cases) assert.equal(c.rehearsal?.seeds, 30, c.name);
  });
} finally {
  if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} checks passed.`);
