import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { RunReport, RunTimeline } from "@kylewillett/steadfast";
import { evaluate, type EvalCase, type EvalResults, type EvalRehearsal, type Recording } from "@kylewillett/steadfast/evals";
import { triageAgent, triageResult } from "../agent.js";
import { getPrompt } from "../prompts.js";
import { toIncidentView, type Incident } from "../types.js";
import type { RunConfig } from "./report.js";
import { scoreIncident } from "./score.js";

/**
 * Replay and rehearsal on Steadfast (Phase 8). A live eval records each
 * incident's run (src/eval/runner.ts). Replaying a recording runs the agent as
 * the code is now, answers each model call from the recording while the request
 * matches it, and says where a change takes the run off it. Rehearsing it runs it
 * again under faults drawn from seeds: rate limits, timeouts, cut-off streams,
 * crashed tools, process kills, a failing journal and drifting clocks. Neither
 * calls a model.
 */

/** What replay scores, from log-triage's own scorer, flattened for Steadfast's report. */
export type ReplayScores = {
  submitted: boolean;
  top1: boolean;
  top1Lenient: boolean;
  top3: boolean;
  evidencePrecision: number;
  evidenceRecall: number;
  herringsCited: number;
};

/** One incident's case: its recording, the agent as it is now, and log-triage's scorer. */
export function replayCase(incident: Incident, recording: Recording, config: Pick<RunConfig, "model" | "prompt">): EvalCase<ReplayScores> {
  const view = toIncidentView(incident);
  const prompt = getPrompt(config.prompt ?? undefined);
  return {
    name: incident.id,
    input: prompt.firstMessage(view),
    recording,
    agents: (env) => [triageAgent(view, prompt.id, { model: env.model("triage"), persistence: env.persistence, clock: env.clock })],
    score: (report: RunReport, timeline: RunTimeline) => {
      const result = triageResult(timeline, report, { incidentId: incident.id, model: config.model, prompt: prompt.id, runId: report.runId });
      const s = scoreIncident(incident, result);
      return {
        submitted: result.outcome === "submitted",
        top1: s.top1,
        top1Lenient: s.top1Lenient,
        top3: s.top3,
        evidencePrecision: s.evidence.precision,
        evidenceRecall: s.evidence.recall,
        herringsCited: s.herringsCited,
      };
    },
  };
}

/** A run directory's recordings, as cases over the incidents they were made on. */
export function loadReplayCases(runDir: string, incidents: readonly Incident[]): EvalCase<ReplayScores>[] {
  const config = JSON.parse(readFileSync(resolve(runDir, "config.json"), "utf8")) as RunConfig;
  const recordingsDir = resolve(runDir, "recordings");
  if (!existsSync(recordingsDir)) {
    throw new Error(`${runDir} has no recordings. Only runs on Steadfast (tools v3 on) record theirs.`);
  }
  const byId = new Map(incidents.map((i) => [i.id, i]));
  return readdirSync(recordingsDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const id = f.slice(0, -".json".length);
      const incident = byId.get(id);
      if (!incident) throw new Error(`Recording ${f} is for an incident that isn't in ${config.dataset.dir}.`);
      const recording = JSON.parse(readFileSync(resolve(recordingsDir, f), "utf8")) as Recording;
      return replayCase(incident, recording, config);
    });
}

/** Replays every case, and rehearses each one too when `rehearse` is given. */
export function replayCases(cases: readonly EvalCase<ReplayScores>[], rehearse?: EvalRehearsal): Promise<EvalResults<ReplayScores>> {
  return evaluate(cases, { mode: "replay", ...(rehearse ? { rehearse } : {}) });
}

/** Cases that didn't match their recording, threw, or failed a seed. */
export function misses(results: EvalResults<ReplayScores>): string[] {
  return results.cases
    .filter((c) => c.outcome.kind !== "matched" || (c.rehearsal?.failures.length ?? 0) > 0)
    .map((c) => c.name);
}
