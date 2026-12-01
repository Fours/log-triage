import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { sqlitePersistence } from "@kylewillett/troupe/persistence/sqlite";
import { record } from "@kylewillett/steadfast/evals";
import { DEFAULT_BUDGET, FATAL_API_ERRORS, RUNTIME, TOOLS_VERSION, triage, type ApiErrorKind, type Effort, type TriageOptions, type TriageResult } from "../agent.js";
import { sha256 } from "../generator/manifest.js";
import { getPrompt } from "../prompts.js";
import { loadIncident } from "../tools.js";
import { toIncidentView, type Incident, type IncidentView } from "../types.js";
import { BASELINE_MODEL, baselineTriage } from "./baseline.js";
import { renderLeaderboard, renderRunReport, resumeCommand, runPrompt, type LeaderboardEntry, type RunConfig } from "./report.js";
import { scoreIncident, summarize, type IncidentScore, type Summary } from "./score.js";

/**
 * Run a model over the labeled dataset and write a self-contained run
 * directory under <resultsDir>/runs/<runId>/:
 *
 *   config.json          model, effort, budget, dataset version, git commit, status
 *   incidents/<id>.json  the full TriageResult (verdict + trace) and its score
 *   recordings/<id>.json the incident's Steadfast run as a recording, which
 *                        `npm run eval -- --replay` replays with no model calls
 *   summary.json         aggregate metrics (over finished incidents)
 *   report.md            human-readable report
 *   runs.db              every incident's journal (gitignored)
 *
 * Each incident is a durable Steadfast run in runs.db, and is written out as
 * soon as it finishes. An interrupted eval picks up where it stopped with
 * `resume`: an incident cut off mid-investigation resumes from its journal, with
 * no model call made twice, and one that hit an API error starts again as a new run.
 * A run stops early on errors every incident would hit (billing, auth, a bad
 * request, an unknown model), and a run with unfinished incidents is marked
 * incomplete and left off the leaderboard.
 */

export type TriageFn = (view: IncidentView, opts: TriageOptions) => Promise<TriageResult>;

export interface EvalOptions {
  /** Repo root, for git metadata and relative paths in config. */
  root: string;
  /** Holds runs/ and the README.md leaderboard. */
  resultsDir: string;
  datasetDir: string;
  model: string;
  /** Prompt version (src/prompts.ts); defaults like the agent's. Ignored for the baseline. */
  prompt?: string;
  effort: Effort | null;
  baseline?: boolean;
  ids?: string[];
  difficulty?: string;
  limit?: number;
  concurrency: number;
  runId?: string;
  resume?: boolean;
  /** Override the agent (tests). */
  triageFn?: TriageFn;
  log?: (line: string) => void;
}

export interface EvalOutcome {
  runId: string;
  runDir: string;
  complete: boolean;
  /** Incidents without a finished result (never run, or ended in an API error). */
  pending: string[];
  stoppedBy: RunConfig["stoppedBy"];
  summary: Summary;
}

interface IncidentRecord {
  score: IncidentScore;
  result: TriageResult;
}

export function loadDataset(datasetDir: string, filter: Pick<EvalOptions, "ids" | "difficulty" | "limit"> = {}) {
  const manifestPath = resolve(datasetDir, "manifest.json");
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : null;
  const files: string[] = manifest
    ? manifest.incidents.map((m: { file: string }) => m.file)
    : readdirSync(datasetDir).filter((f) => f.endsWith(".json"));
  // v2 sets aren't committed: their manifest carries a hash per incident, so a
  // missing or stale file is caught here instead of producing a wrong run.
  const missing = files.filter((f) => !existsSync(resolve(datasetDir, f)));
  if (missing.length) {
    throw new Error(
      `${missing.length} incident file(s) missing in ${datasetDir} (e.g. ${missing[0]}). Generate the set first: ${generateCommand(datasetDir)}`,
    );
  }
  if (manifest) {
    for (const m of manifest.incidents as Array<{ file: string; sha256?: string }>) {
      if (m.sha256 && sha256(readFileSync(resolve(datasetDir, m.file), "utf8")) !== m.sha256) {
        throw new Error(`${m.file} in ${datasetDir} doesn't match its manifest hash. Regenerate the set: ${generateCommand(datasetDir)}`);
      }
    }
  }
  let incidents: Incident[] = files.map((f) => loadIncident(resolve(datasetDir, f)));
  if (filter.ids) {
    const wanted = new Set(filter.ids);
    incidents = incidents.filter((i) => wanted.has(i.id));
  }
  if (filter.difficulty) incidents = incidents.filter((i) => i.label.difficulty === filter.difficulty);
  if (filter.limit) incidents = incidents.slice(0, filter.limit);
  return { incidents, manifest };
}

function gitInfo(root: string): RunConfig["git"] {
  try {
    return {
      commit: execSync("git rev-parse --short HEAD", { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(),
      dirty: execSync("git status --porcelain", { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim().length > 0,
    };
  } catch {
    return { commit: "unknown", dirty: false };
  }
}

/**
 * Run-id tag for a dataset: its path under incidents/ with "/" → "-" ("test",
 * "v2-test"). The v1 dev set is untagged, so run ids from before Phase 7 don't change.
 */
export function datasetTagFor(datasetDir: string): string | null {
  if (datasetDir === "incidents/generated") return null;
  const under = datasetDir.startsWith("incidents/") ? datasetDir.slice("incidents/".length) : datasetDir.split("/").pop()!;
  return under.replace(/\//g, "-");
}

function generateCommand(datasetDir: string): string {
  const d = datasetDir.replace(/\\/g, "/");
  if (d.endsWith("incidents/v2/test")) return "npm run generate -- --v2 --test";
  if (d.endsWith("incidents/v2/dev")) return "npm run generate -- --v2";
  if (d.endsWith("incidents/test")) return "npm run generate -- --test";
  return "npm run generate";
}

/** Runs written before `status` existed are complete. */
export const isComplete = (c: RunConfig) => (c.status ?? "complete") === "complete";

export async function runEval(opts: EvalOptions): Promise<EvalOutcome> {
  const log = opts.log ?? console.log;
  const model = opts.baseline ? BASELINE_MODEL : opts.model;
  const effort = opts.baseline ? null : opts.effort;
  const prompt = opts.baseline ? null : getPrompt(opts.prompt).id; // throws on an unknown version
  const datasetDir = relative(opts.root, opts.datasetDir);
  const datasetTag = datasetTagFor(datasetDir);
  const triageFn: TriageFn = opts.triageFn ?? ((view, o) => triage(view, o));
  const runsDir = resolve(opts.resultsDir, "runs");

  const { incidents, manifest } = loadDataset(opts.datasetDir, opts);
  if (incidents.length === 0) throw new Error("No incidents selected.");

  const today = new Date().toISOString().slice(0, 10);
  const runId = opts.runId ?? [today, model.replace(/[^a-z0-9.-]+/gi, "-"), prompt, effort, datasetTag].filter(Boolean).join("_");
  const runDir = resolve(runsDir, runId);
  const incidentsDir = resolve(runDir, "incidents");
  if (existsSync(runDir) && !opts.resume) {
    throw new Error(`Run ${runId} already exists. Pass --resume to continue it, or --run-id to start a new one.`);
  }
  mkdirSync(incidentsDir, { recursive: true });

  const configPath = resolve(runDir, "config.json");
  const config: RunConfig = existsSync(configPath)
    ? JSON.parse(readFileSync(configPath, "utf8"))
    : {
        runId,
        model,
        prompt,
        ...(opts.baseline ? {} : { tools: TOOLS_VERSION, runtime: RUNTIME }),
        effort,
        dataset: {
          dir: datasetDir,
          generatorVersion: manifest?.generatorVersion ?? null,
          seed: manifest?.seed ?? null,
          incidents: incidents.length,
        },
        budget: opts.baseline ? null : { ...DEFAULT_BUDGET },
        concurrency: opts.concurrency,
        git: gitInfo(opts.root),
        startedAt: new Date().toISOString(),
        finishedAt: null,
      };
  if (config.model !== model) throw new Error(`Run ${runId} was made with ${config.model}, not ${model}.`);
  if (runPrompt(config) !== prompt) throw new Error(`Run ${runId} was made with prompt ${runPrompt(config)}, not ${prompt}.`);
  if (config.dataset.dir !== datasetDir) throw new Error(`Run ${runId} was made on ${config.dataset.dir}, not ${datasetDir}.`);
  if (!opts.baseline && (config.tools ?? 1) !== TOOLS_VERSION) {
    throw new Error(`Run ${runId} was made with tools v${config.tools ?? 1}; this code has tools v${TOOLS_VERSION}. Start a new run.`);
  }
  config.status = "incomplete";
  config.finishedAt = null;
  delete config.stoppedBy;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");

  const recordPath = (id: string) => resolve(incidentsDir, `${id}.json`);
  const readRecord = (id: string): IncidentRecord | null =>
    existsSync(recordPath(id)) ? (JSON.parse(readFileSync(recordPath(id), "utf8")) as IncidentRecord) : null;
  const finished = (id: string) => {
    const rec = readRecord(id);
    return !!rec && rec.result.outcome !== "api_error"; // retry API failures on resume
  };

  const recordingsDir = resolve(runDir, "recordings");
  // Opened only for a model's runs: the baseline makes none.
  const persistence = opts.baseline ? null : sqlitePersistence({ path: resolve(runDir, "runs.db") });
  if (persistence) mkdirSync(recordingsDir, { recursive: true });

  const todo = incidents.filter((i) => !finished(i.id));
  log(
    `\n=== Eval ${runId}: ${model}${prompt ? ` · prompt ${prompt}` : ""}${effort ? ` · effort ${effort}` : ""} · ${datasetDir} · ${incidents.length} incidents` +
      `${todo.length < incidents.length ? `, ${incidents.length - todo.length} already done` : ""} · concurrency ${opts.concurrency} ===\n`,
  );

  let stoppedBy: RunConfig["stoppedBy"];
  let count = 0;

  async function runOne(incident: Incident): Promise<void> {
    const view = toIncidentView(incident);
    const result =
      opts.baseline || !persistence
        ? baselineTriage(view)
        : await triageFn(view, {
            model,
            prompt: prompt ?? undefined,
            effort: effort ?? undefined,
            persistence,
            // A run that failed is final under its id, so a retry is a new run.
            runId: nextRunId(incident.id, readRecord(incident.id)?.result),
            onFinished: async (agent, runId) => {
              const recording = await record([agent], runId);
              writeFileSync(resolve(recordingsDir, `${incident.id}.json`), JSON.stringify(recording) + "\n");
            },
          });
    const score = scoreIncident(incident, result);
    writeFileSync(recordPath(incident.id), JSON.stringify({ score, result } satisfies IncidentRecord, null, 2) + "\n");
    count += 1;

    if (result.outcome === "api_error") {
      log(`[${String(count).padStart(2)}/${todo.length}] ${incident.id} ! API error (${result.apiErrorKind}): ${result.error}`);
      if (result.apiErrorKind && FATAL_API_ERRORS.has(result.apiErrorKind) && !stoppedBy) {
        stoppedBy = { kind: result.apiErrorKind, message: result.error ?? "" };
      }
      return;
    }
    const mark = score.top1 ? "✓" : score.top1Lenient ? "~" : "✗";
    log(
      `[${String(count).padStart(2)}/${todo.length}] ${incident.id} ${mark} ${score.predicted ?? score.outcome}` +
        `${score.confidence !== null ? ` (${score.confidence.toFixed(2)})` : ""} vs ${score.truth}` +
        ` · evidence ${score.evidence.correct}/${score.evidence.cited}` +
        `${score.costUsd !== null ? ` · $${score.costUsd.toFixed(3)}` : ""}` +
        `${opts.baseline ? "" : ` · ${(score.durationMs / 1000).toFixed(0)}s`}`,
    );
  }

  // Workers stop pulling new incidents once a fatal error is seen; in-flight ones finish.
  const queue = [...todo];
  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, queue.length) }, async () => {
      while (!stoppedBy) {
        const next = queue.shift();
        if (!next) break;
        await runOne(next);
      }
    }),
  );

  persistence?.close();

  // ---- Score and report (over finished incidents) ----
  const pending = incidents.filter((i) => !finished(i.id)).map((i) => i.id);
  const scores = incidents.filter((i) => finished(i.id)).map((i) => readRecord(i.id)!.score);
  const summary = summarize(scores);
  const complete = pending.length === 0;

  config.status = complete ? "complete" : "incomplete";
  config.dataset.incidents = incidents.length;
  if (stoppedBy) config.stoppedBy = stoppedBy;
  config.finishedAt = complete ? new Date().toISOString() : null;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  writeFileSync(resolve(runDir, "summary.json"), JSON.stringify({ ...summary, complete, pending }, null, 2) + "\n");
  writeFileSync(resolve(runDir, "report.md"), renderRunReport(config, summary, scores, pending));
  writeLeaderboard(opts.resultsDir);

  if (stoppedBy) {
    log(`\nStopped early: ${describeFatal(stoppedBy.kind)}\n  ${stoppedBy.message}`);
  }
  if (!complete) {
    log(
      `\nIncomplete: ${pending.length} of ${incidents.length} incidents unfinished. It's left off the leaderboard. ` +
        `Fix the cause, then continue (finished incidents are kept):\n  ${resumeCommand(config)}`,
    );
  } else {
    const s = summary;
    log(
      `\ntop-1 ${(s.overall.top1 * 100).toFixed(0)}% · lenient ${(s.overall.top1Lenient * 100).toFixed(0)}% · top-3 ${(s.overall.top3 * 100).toFixed(0)}%` +
        ` · evidence P ${(s.overall.evidencePrecision * 100).toFixed(0)}% R ${(s.overall.evidenceRecall * 100).toFixed(0)}%` +
        ` · ECE ${s.calibration.ece.toFixed(2)}` +
        `${s.cost.totalUsd !== null ? ` · total $${s.cost.totalUsd.toFixed(2)}` : ""}`,
    );
  }
  log(`Report: ${relative(opts.root, resolve(runDir, "report.md"))}`);

  return { runId, runDir, complete, pending, stoppedBy, summary };
}

/**
 * The run id an incident's next attempt runs as: its own id the first time, and
 * `<id>-r2`, `<id>-r3`… after runs that ended in an API error.
 */
export function nextRunId(incidentId: string, prior: TriageResult | undefined): string {
  if (!prior || prior.outcome !== "api_error") return incidentId;
  const last = prior.runId?.match(/-r(\d+)$/);
  return `${incidentId}-r${last ? Number(last[1]) + 1 : 2}`;
}

function describeFatal(kind: ApiErrorKind | string): string {
  switch (kind) {
    case "billing":
      return "out of API credits (or another billing problem). Add credits in the Claude Console, then resume.";
    case "auth":
      return "the API key was rejected. Check ANTHROPIC_API_KEY, then resume.";
    case "not_found":
      return "the model wasn't found. Check the model id, then resume.";
    case "bad_request":
      return "the API rejected the request itself, so every incident would fail the same way.";
    default:
      return kind;
  }
}

/** Rewrite <resultsDir>/README.md from every complete run on disk. */
export function writeLeaderboard(resultsDir: string): void {
  const runsDir = resolve(resultsDir, "runs");
  const entries: LeaderboardEntry[] = readdirSync(runsDir)
    .filter((d) => existsSync(resolve(runsDir, d, "summary.json")) && existsSync(resolve(runsDir, d, "config.json")))
    .map((d) => ({
      config: JSON.parse(readFileSync(resolve(runsDir, d, "config.json"), "utf8")) as RunConfig,
      summary: JSON.parse(readFileSync(resolve(runsDir, d, "summary.json"), "utf8")) as Summary,
    }))
    .filter((e) => isComplete(e.config));
  writeFileSync(resolve(resultsDir, "README.md"), renderLeaderboard(entries));
}
