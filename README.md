# log-triage

An LLM agent that investigates production logs and returns a **ranked root-cause triage** — each hypothesis backed by the specific log lines it cites, with a calibrated confidence and a recommended next action. It is built to be **measured**: the point of the project is the eval harness, not the demo.

> Status: **Phase 8 complete**: the agent runs on [Steadfast](#on-steadfast-phase-8), and scores as it did on its own loop, within the run-to-run noise measured in Phase 7. Its 48 v2 test incidents are recorded, and every change is replayed and rehearsed against them for free. Showcase page: [log-triage.kylewillett.com](https://log-triage.kylewillett.com) (source in [`site/`](site/)), with recorded investigations you can replay step by step. Model comparison on a held-out test set of 48 incidents: **Haiku 5.5 gets every root cause right at $0.003 per incident**, the same accuracy and evidence quality as Opus 5.5 for 1/15 of the cost. Prompt work (Phase 4) raised evidence precision from 63% to ~90%. The keyword baseline gets 54%. Phase 7 built a much harder incident set: **every model still scored 92–100% top-1**, and three identical runs of one model spread 8 points, so no model wins on diagnosis. See the [results](results/README.md), the [iteration log](results/ITERATIONS.md), the [model comparison](#model-comparison-phase-5) and [harder incidents](#harder-incidents-phase-7).

## Why this exists

Wiring up an LLM API call is software engineering. Making a non-deterministic system reliable *and proving it* is AI engineering. This project is organized around the parts that show the second thing:

- **Context engineering.** Logs don't fit in a context window. The agent is given the alert and a service-level overview, but **not** the raw logs — it must pull evidence through tools (`search_logs`, `get_context`, `correlate_trace`). It only ever sees what it asks for.
- **Agentic tool use.** It *investigates* in a loop: form a hypothesis, pull more lines, follow a trace across services, revise — then submit a structured verdict. (See the trace printed by the CLI.)
- **A clear LLM / not-LLM boundary.** The model reasons. It does **not** parse timestamps, filter log levels, or correlate trace ids — that is deterministic code in [`src/tools.ts`](src/tools.ts), which is unit-tested with no API key. The model's job is judgment; the plumbing's job is retrieval.
- **Evals.** A labeled incident set and a deterministic scorer (no LLM judge): root-cause accuracy (top-1 / top-3), evidence precision/recall, red herrings cited, confidence calibration, and cost/latency per incident. Results land in [`results/`](results/) so runs can be compared across models and prompt changes.

## Architecture

```
alert + service overview
        │
        ▼
   ┌─────────┐     search_logs / get_context /        ┌──────────────┐
   │  agent  │ ───  correlate_trace / list_services ──▶│ deterministic│
   │  (loop) │ ◀─── matched lines (capped)  ──────────│  log tools   │
   └─────────┘                                         └──────────────┘
        │ submit_triage(verdict)   ← terminal tool, schema-validated
        ▼
  ranked hypotheses + cited evidence lines + confidence + action
```

The agent never sees the ground-truth `label` on an incident: the CLI strips it to an `IncidentView` before the loop runs ([`toIncidentView`](src/types.ts)). The label exists only for the scorer.

## The agent loop

Since Phase 8 the agent runs on [Steadfast](https://github.com/Fours/steadfast) (`@kylewillett/steadfast`), a runtime for durable agents. Each investigation is a Steadfast run, and its journal holds every model response and tool result. A run that's cut off resumes from its journal, with no model call made twice. Phases 0–7 ran on a loop of log-triage's own over the SDK; [Phase 8](#on-steadfast-phase-8) says what moving changed.

Every investigation ends with an `outcome`: `submitted`, `budget_exhausted`, `no_verdict`, `refused` or `api_error`. It never throws, so one bad incident can't stop a run over 48 of them.

- **Tools.** The tools are Steadfast tools over the incident's logs ([`src/agent.ts`](src/agent.ts)). Each is pure, so each is safe to run again after a crash. `submit_triage` takes the verdict as its input, and its result tells the agent the investigation is over. The agent then ends its turn, which ends the run.
- **Budgets.** Steadfast enforces limits on turns (21, the closing turn included), total tokens (600k) and wall-clock time (5 min, across restarts). A run that reaches one ends there, as `budget_exhausted` unless a triage was already submitted.
- **Failures.** Steadfast retries 429, 5xx and connection errors with backoff, and journals each attempt. What still fails is classified (`rate_limited`, `overloaded`, `auth`, `bad_request`, …) from the SDK error the adapter keeps, so an eval run can tell "rerun later" from "bug". Refusals are recorded, not hidden. There's deliberately **no model fallback**, which would quietly mix two models' answers into one model's score.
- **Parallel tool calls.** Every `tool_use` in a turn is answered, in order, in one message. If two `submit_triage` calls are accepted in one turn, the first counts.
- **Bad input.** Tool arguments and the verdict are checked with zod before a tool runs. A bad argument, a time filter that doesn't read, a verdict citing lines that don't exist, or a top hypothesis with no evidence all go back to the agent as an error it can fix.
- **Append-only history and caching.** Earlier turns are never edited, so thinking blocks go back exactly as they came, and the prompt-cache prefix stays stable. Each request caches everything sent so far.
- **Only the adapter calls the SDK.** `npm run test:agent` checks that nothing in `src/` calls the Anthropic SDK except through Steadfast's adapter.

## The eval

`npm run eval` runs the agent over all 48 incidents (4 at a time) and scores every verdict against its label in plain code. Scores are exact and two runs differ only because the model did.

| Metric | What it measures |
|---|---|
| **top-1** | The top hypothesis is the labeled root cause. No verdict counts as wrong. |
| **top-1 (lenient)** | The top hypothesis is the root cause *or* a labeled defensible alternative (ambiguous incidents only). |
| **top-3** | The root cause is among the first three hypotheses. |
| **evidence precision / recall** | The top hypothesis's cited lines vs. the labeled evidence lines. Did it cite the right lines, and enough of them? |
| **herring cites** | Planted red-herring lines cited anywhere in the verdict. |
| **ECE / Brier** | Whether top-1 confidence tracks correctness. "Confidently wrong" counts misses at confidence ≥ 0.8. |
| **cost, latency, turns** | Dollars per incident from token usage × list price (cache reads/writes included), p50/p95 wall-clock, tool calls. |
| **outcomes** | submitted / budget exhausted / no verdict / refused / API error. |

Every run writes a directory under [`results/runs/`](results/runs/): `config.json` (model, effort, budget, dataset version, git commit), one JSON per incident with the full trace and its score, `summary.json`, and a `report.md` with breakdowns by difficulty and root cause, a calibration table, a confusion matrix and the list of misses. [`results/README.md`](results/README.md) is the leaderboard across runs.

```bash
npm run eval -- --baseline                        # free: the keyword baseline
npm run eval                                      # Opus 5.5, default prompt and effort, dev set
npm run eval -- --prompt v2 --effort low          # a prompt version from src/prompts.ts
npm run eval -- --test                            # the held-out test set (incidents/test)
npm run eval -- --model claude-haiku-5-5 --limit 8
npm run eval -- --run-id <id> --resume ...        # continue an interrupted run (the exact command is printed)
npm run compare -- <runA> <runB>                  # paired difference between two runs, with 95% intervals (free)
npm run rescore                                   # rebuild summaries and reports from saved scores (free)
npm run eval -- --replay <runId>                  # replay a run's recordings against the code as it is now (free)
npm run eval -- --replay <runId> --rehearse       # ...and rehearse each one under faults from 200 seeds (free)
```

**Interrupted runs.** Each incident is a durable Steadfast run, journaled in the run directory's `runs.db` (not committed), and its result is saved the moment it finishes. Nothing paid for is lost, even partway through an investigation.
- **Errors that would hit every incident stop the run.** Out of credits (402 `billing_error`), a rejected key, an unknown model or a malformed request stop it after the incidents already in flight, with a message saying what to fix.
- **Transient errors are retried later.** A rate limit that outlasts the SDK's retries is recorded, and the run carries on.
- **An unfinished run is flagged.** It is marked incomplete, its report says so up top, and it stays off the leaderboard. Resuming retries only the unfinished incidents. One cut off partway through picks up from its journal. One that ended in an API error starts again as a new run (`<id>-r2`).

**The baseline.** A no-LLM grep picks the root cause whose failure phrases match the most WARN/ERROR lines. Its patterns were written knowing the generator's wording, so it's a deliberately strong floor. It reaches **50% top-1 and 85% top-3**, with 43% evidence precision, and it never finds a bad deploy (deploy lines are INFO). The agent has to beat that clearly to justify its cost.

### First results

| | top-1 | top-3 | evidence P / R | ECE | cost / incident | p50 latency |
|---|---:|---:|---:|---:|---:|---:|
| keyword baseline (no LLM) | 50% | 85% | 43% / 43% | 0.28 | — | — |
| **Opus 5.5** (default effort) | **96%** | **100%** | 64% / 94% | 0.16 | $0.05 | 13s |

What the first run says, and what it means for the next phases:

- **The dataset is close to saturated for Opus 5.5.** 46/48 top-1, 15/16 on hard incidents, every investigation finished in ~4 tool calls with no budget hits. Root-cause accuracy leaves little room for prompt work (Phase 4) to show up. The interesting comparisons are cheaper models (Phase 5) and a harder incident set.
- **Evidence precision is the real headroom.** The agent finds nearly all the evidence (94% recall), but a third of what it cites is downstream symptoms: of 453 lines cited across all top hypotheses, 291 were evidence, 153 symptoms, 9 background noise, and **0 red herrings**. It describes the whole chain where the label wants the cause. That's a prompt-level fix, and a clean target for Phase 4.
- **It's under-confident, not over-confident.** 36 answers at ~0.87 confidence were all right, and none were confidently wrong. The ECE of 0.16 is almost entirely under-confidence.
- **Both misses are the same scenario** (`db-lock-wait`): an idle transaction holding a row lock. The agent named the lock-holder correctly, then called it `resource_exhaustion` with `dependency_timeout` second. That's arguably a defensible reading the label doesn't accept. The label is left as it is: changing labels after seeing the results would be grading to the answer.

### Prompt iterations (Phase 4)

Prompts are versioned in [`src/prompts.ts`](src/prompts.ts), tuned on the dev set, and then checked once on a **held-out test set**: a different seed, with every scenario on a different service topology. The full story, including the attempt that made things worse, is in [`results/ITERATIONS.md`](results/ITERATIONS.md).

| held-out test set | top-1 | lenient | evidence P / R | ECE | cost / incident | p50 latency |
|---|---:|---:|---:|---:|---:|---:|
| keyword baseline | 54% | 56% | 47% / 47% | 0.24 | — | — |
| v1 (Phase 3 prompt) | 94% | 98% | 63% / 95% | 0.17 | $0.048 | 12.0s |
| **v3** | **98%** | **100%** | 89% / 89% | **0.07** | $0.055 | 12.5s |
| **v3, low effort** | **98%** | **100%** | **91%** / 85% | 0.08 | **$0.038** | **7.7s** |

- **v2: what counts as evidence.** Cite the fault at its origin and its direct failures, not gateway 5xxs or saturated pools further downstream. Add a confidence rubric. Precision went from 64% to 89%, and ECE from 0.16 to 0.04.
- **v3: define the categories.** The prompt had listed eight bare category names. Adding a definition for each and tie-break rules fixed every boundary miss, including the lock-wait scenario that v1 always missed. Those rules came from dev-set errors, so they could have been overfitting. On the held-out set v3 fixed the same kinds of misses, but with 48 easy incidents the top-1 gain (+4 pts) is within noise; the evidence-precision gain (+26 pts, 95% interval +21 to +30) is not.
- **v4: seed the overview with each service's earliest warning (rejected).** It anchored the agent on red herrings: recall dropped and herring citations rose.
- **Measuring cost needs a cold cache.** Runs that share a prompt prefix and start within 5 minutes of each other read each other's prompt cache. One dev run looked 40% cheaper than it was. The held-out runs were ordered so none could share cache.

### Model comparison (Phase 5)

Prompt v3 on the held-out test set. Each model ran at `low` and `medium` effort. Opus's "default" run is `medium`, its default; Sonnet's default is `high`, so explicit levels keep the comparison even. Every run was cold (no cache shared across runs).

| model, effort | top-1 | lenient | evidence P / R | ECE | cost / incident | p50 latency | tool calls |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Haiku 5.5, low** | **100%** | 100% | 90% / 87% | 0.16 | **$0.0026** | 10.3s | 5.0 |
| Haiku 5.5, medium | 100% | 100% | 88% / 88% | 0.15 | $0.0030 | 12.4s | 7.4 |
| Sonnet 5.5, low | 98% | 100% | 92% / 73% | 0.09 | $0.017 | **4.6s** | 1.5 |
| Sonnet 5.5, medium | 98% | 100% | 92% / 74% | 0.10 | $0.018 | 5.2s | 1.7 |
| Opus 5.5, low | 98% | 100% | 91% / 85% | 0.08 | $0.038 | 7.7s | 1.8 |
| Opus 5.5, medium | 98% | 100% | 89% / 89% | 0.07 | $0.055 | 12.5s | 4.2 |

Paired differences against Opus at low effort (`npm run compare`, 95% bootstrap intervals over the same 48 incidents):

| vs. Opus, low | top-1 | evidence precision | evidence recall | cost / incident | latency |
|---|---:|---:|---:|---:|---:|
| Haiku, low | +2 pts [0, +6] | −0 pts [−4, +3] | +2 pts [−4, +7] | **−$0.036** [−0.038, −0.034] | +3.1s [+2.0, +4.1] |
| Sonnet, low | 0 pts [0, 0] | +2 pts [0, +4] | **−12 pts** [−16, −8] | **−$0.021** [−0.023, −0.020] | **−3.2s** [−4.0, −2.5] |

What this says:

- **On this dataset the cheapest model is the right one.** Haiku matches Opus on root cause and on evidence, within noise, at 1/15 of the cost. It gets there by doing more work: about 5 tool calls to Opus's 2, which is why it's 3s slower. Effort barely matters for Haiku. Medium costs more and takes longer, and the evidence numbers don't move outside noise.
- **Sonnet is the fastest, but cites the least.** It reads the fewest lines (1.5 tool calls) and cites 5.0 lines per incident against 6.5 labeled, so its recall is 12 points below Opus's. Its confidence is the most informative: its one miss was its only answer below 0.8.
- **Haiku is under-confident, not miscalibrated the dangerous way.** It was right on all 48, at 0.84 average confidence. No model gave a confidently wrong answer.
- **All three models are at the ceiling on root cause** (98–100%, the only misses picking the labeled alternative). The dataset can rank them on cost, latency and evidence, but not on diagnosis. A harder incident set is the next step before trusting a model choice on real incidents. Until then, the default stays Opus 5.5, and `TRIAGE_MODEL=claude-haiku-5-5` is the cost-optimal setting this eval supports.

Phase 5 cost $2.00: the four runs above (Opus's two are from Phase 4) plus a one-incident smoke test per model.

### Harder incidents (Phase 7)

Phase 5 left every model at 98–100% top-1, so the eval couldn't rank them on diagnosis. Phase 7 built **generator v2** to break the shortcuts the agents had been seen using, then re-ran the matrix on it. The plan, every pilot and every decision are in [docs/milestone-7.md](docs/milestone-7.md) and [results/DATASET-V2.md](results/DATASET-V2.md).

**What v2 adds** (v1 datasets and runs are unchanged; v2 is a new pair of 48-incident sets, generated from a seed and checked by hash):

- **Quiet causes:** the originating lines logged at INFO or DEBUG, so `level: WARN` no longer lands on them.
- **Paraphrased evidence:** the same failure logged 2–4 ways, so one grep doesn't collect it.
- **Long haystacks:** 1,076–5,445 lines on the v2 test set, instead of 120–410.
- **Loud decoys:** error floods on unrelated services that out-shout the real path, some starting with the fault.
- **Lookalike events:** a harmless deploy, config reload or migration on the failing path minutes before the fault.
- **A concurrent incident:** a second, real fault that doesn't explain the alert.

Generator tests check that it's still fair: every evidence line is reachable with label-free queries, the alert names no cause, decoys and lookalikes never mimic an acceptable answer, and the keyword baseline falls to 15% top-1 on the v2 test set (54% on v1).

**It didn't separate the models.** The goal was Opus medium at 65–85% top-1 on the v2 dev set; after two pilot rounds it was at 94% (100% lenient) on the hardest tier. On the v2 test set, prompt v3, cold cache, all runs complete:

| model, effort | top-1 | lenient | hard top-1 | evidence P / R | cost / incident | p50 latency | tool calls |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Haiku 5.5, low** (mean of 3 runs) | 97% | 97% | 92% | 84% / 85% | **$0.0039** | 13.4s | 8.3 |
| Haiku 5.5, medium | 96% | 96% | 94% | 84% / 89% | $0.0056 | 16.3s | 11.8 |
| Sonnet 5.5, low | 94% | 98% | 88% | 91% / 71% | $0.023 | **5.7s** | 2.3 |
| Sonnet 5.5, medium | 96% | 100% | 88% | 92% / 75% | $0.025 | 6.3s | 2.5 |
| Opus 5.5, low | 100% | 100% | 100% | 90% / 80% | $0.050 | 7.3s | 2.6 |
| Opus 5.5, medium | 98% | 100% | 94% | 89% / **89%** | $0.076 | 14.2s | 5.3 |

What this says:

- **Run-to-run noise is larger than the gaps between models.** Three identical Haiku low runs scored 100%, 92% and 98% top-1. The paired bootstrap, which this project uses for every comparison, called run 1 vs. run 2 a real difference (−8.3 pts, 95% [−16.7, −2.1]). It resamples incidents, not reruns, so it understates noise. On top-1, no gap between models (the largest is Sonnet low, −6 pts against Opus low) is bigger than that 8-point spread. **No model wins on diagnosis.**
- **The models didn't take the bait.** In 384 investigations, no top hypothesis cited a lookalike, a decoy or the second incident. The models follow the failing request's chain and ignore whatever isn't on it, however loud or well-timed. Of 13 misses, 6 picked the labeled acceptable answer. The only miss that cited a red herring blamed a deploy of the crash-looping consumer, and that label is debatable (below).
- **What does separate them, beyond the measured noise:** cost (Haiku is 1/13 of Opus low, −$0.046 per incident [−0.051, −0.042]), latency (Sonnet low is 1.9s faster than Opus low [1.1, 2.7]; Haiku is 5.2s slower [3.9, 6.4]), and evidence recall (Sonnet low −10 pts [−14, −6] and Opus medium +8 pts [+5, +12] against Opus low, both beyond Haiku's 5-point run-to-run spread).
- **The cheapest model is still the right one.** Haiku's diagnosis is indistinguishable from Opus's on the harder set too, at 1/13 of the cost. Its evidence precision is 4–7 points lower than Opus low's, close to its own 4-point run-to-run spread.
- **Budgets never bound** (0 of 384 investigations), even on 5,000-line logs.

**A debatable label.** In the consumer-crash-loop scenario, a Phase 1 herring plants a deploy of the queue consumer 1–3 minutes before onset, labeled "not on the failing request path". In that scenario the consumer *is* the service that crashes, so blaming the deploy is defensible. That's what Haiku did in one of three runs ([replay](https://log-triage.kylewillett.com/#replay)). It affects 5 of the 192 incidents across the four sets (gen-046, test-014, h-013, h-023, ht-012). It's documented, not fixed: fixing it would change the v1 sets that every earlier run was scored on.

**Caveat for v1-vs-v2 comparisons:** v2 runs use tools v2, where `search_logs` gained `since`/`until` filters for fairness on long logs. Comparisons between models on v2 don't carry this caveat.

Phase 7 cost $10.94: $1.75 of pilots on the v2 dev set and $9.19 for the eight test-set runs.

## On Steadfast (Phase 8)

Phase 8 moved the agent onto Steadfast, without changing its prompts, tools or scorer. It's [Steadfast's milestone 4, T8](https://github.com/Fours/steadfast/blob/main/docs/milestone-4.md#t8-log-triage-on-steadfast). In return, log-triage gains three things:

- **Durable runs.** An investigation cut off by a crash, a deploy or a closed laptop resumes where it was.
- **Recordings.** Every live eval writes each incident's run to `results/runs/<run>/recordings/<id>.json`: the journal, verbatim, and the agent it ran with.
- **Replay and rehearsal, for free.** A change to a tool, the scorer or the budgets is checked against all 48 recordings with no model calls, and each recording is rehearsed under faults.

### Replay

```bash
npm run eval -- --replay <runId>
```

replays each recording against the agent as the code is now. Each model call is answered from the recording while the request matches it. The first request that doesn't match is reported with its step and why: a tool that now returns something else, input the new schema rejects, a budget the run would break. A changed prompt or tool description counts too, since the model was never asked that. Replay never guesses what a model would have said: a case that leaves its recording needs a live run to say what happens next. A case that replays to its end is scored by the same scorer as a live run.

### Rehearsal

```bash
npm run eval -- --replay <runId> --rehearse
```

does that too, then runs each recording again under faults drawn from 200 seeds. The faults are on the model (rate limits, overloads, timeouts, cut-off responses), on the tools (crashes and hangs), and on the process (kills, a slow or failing journal, drifting clocks). Each seed's run is checked against what must hold for an agent run:

- it ends as recorded
- no model call is made twice for one step
- no idempotency key changes across retries
- budgets hold
- the run finishes

A failure is shrunk to the fewest faults that still break it, with one line that replays it exactly. `--seeds N` sets how many seeds, and `--ids` picks incidents. Rehearsing all 48 takes under a minute.

### What moving changed

The loop's own behaviour changed in four ways:

- **One more turn.** `submit_triage` can't end a run. Its result asks the agent to end its turn, which costs one short, cached turn per incident.
- **No nudges.** A reply in plain text ends the run as `no_verdict`.
- **No last turn.** A budget ends the run without a final turn to submit in.
- **No tool-call budget.** There's no longer a separate limit on tool calls.

No budget bound in 384 investigations on v2, and none of the reference runs needed a nudge. Smaller changes: a repeated identical call runs again rather than being flagged, and bad input is reported in Steadfast's words. Runs on Steadfast record `tools: 3` and `runtime: "steadfast"` in their config.

### The port, measured

Haiku 5.5 at low effort ran the v2 test set once on Steadfast, with prompt v3, on 2026-12-01. The run cost $0.22: [report](results/runs/2026-12-01_claude-haiku-5-5_v3_low_v2-test/report.md), recordings in [`recordings/`](results/runs/2026-12-01_claude-haiku-5-5_v3_low_v2-test/recordings/). It's compared with Phase 7's three identical runs of log-triage's own loop:

| | top-1 | evidence precision | evidence recall | cost / incident | p50 latency | tool calls | turns |
|---|---:|---:|---:|---:|---:|---:|---:|
| own loop, 3 runs (range) | 92–100% | 82–86% | 83–88% | $0.0038–0.0041 | 12.8–13.8s | 8.1–8.5 | 6.3–6.9 |
| own loop, mean | 96.5% | 83.7% | 85.3% | $0.0039 | 13.4s | 8.3 | 6.6 |
| **on Steadfast** | **95.8%** | **87.0%** | **83.2%** | **$0.0047** | **15.5s** | 8.4 | 7.9 |

- **Diagnosis and evidence didn't move beyond the noise.** The test agreed before the run: each metric must differ from the three runs' mean by no more than the largest gap between two of them. It passes on all three:

  | metric | difference | allowed |
  |---|---:|---:|
  | top-1 | −0.7 pts | 8.3 pts |
  | evidence precision | +3.3 pts | 3.4 pts |
  | evidence recall | −2.1 pts | 5.5 pts |

  Precision is near its limit, and the paired bootstrap against the third run calls its gain real: +4.6 pts, 95% [+0.4, +9.0]. That bootstrap also called two identical runs different in Phase 7, so this reads as noise, not as the port citing better.
- **Cost rose 18%, and the closing turn accounts for most of it.** The paired cost difference is +$0.0006 to +$0.0009 per incident, an interval that excludes 0 against each run. Every incident took exactly one turn after its triage was accepted. Those 48 turns cost $0.028 of the run's $0.224 (12%), since each one re-reads the whole, cached transcript. A tool that can finish a run would remove the closing turn ([Steadfast's open question 10](https://github.com/Fours/steadfast/blob/main/docs/milestone-4.md#open-questions)).
- **Latency rose 1.7–3.3s** per incident on average, paired against each run. p50 was 15.5s, against 13.4s. The closing turn accounts for part of that.
- **Nothing else changed.** All 48 submitted, as in every reference run, and no budget bound. The model made 8.4 tool calls per incident, against 8.1–8.5.
- **The recordings replay and hold.** All 48 replay to a match with no model calls, in 3 s. Each scores as its live run did: the same top-1 and the same evidence precision, all 48. Rehearsed under 200 seeds each, all 9,600 runs held, in 46 s. The report's three misses are Haiku's own wrong answers, as in the live run: two top-1, one of them lenient too.

Two gaps in Steadfast would have changed what the agent sees and what a run costs, so they were fixed in Steadfast 0.3.0 before anything was recorded:

- **Text output.** Tool output used to go to the model as one JSON-escaped string. It now goes as plain text.
- **Prompt caching.** Caching and cache-token counts were missing, so a run couldn't be priced.

## The incident dataset

The eval is only as good as its labels, so incidents are generated by **code, not an LLM**: every log line is emitted with a role (`cause`, `symptom`, `herring`, `noise`), and the label's evidence lines are exactly the `cause` lines. One seed reproduces the whole set.

- **Coverage.** 8 root-cause categories × 2 scenario variants × easy/medium/hard = 48 incidents. Scenarios (a held lock, a hung third party, an OOM crash loop, a full disk, a bad release, a broken API contract, a wrong endpoint, a rotated credential, a poison message, a crash-looping consumer, a half-applied migration, a sequence collision, a retry storm, a cache stampede, a provider 5xx outage, a cloud-storage outage) render onto 5 service topologies, so service names don't predict the answer.
- **A real haystack.** 120–410 lines per incident of healthy traffic and housekeeping, well past one 25-line search page.
- **Red herrings.** Deploys of uninvolved services, slow queries, GC pauses, no-op config reloads, a correctly dead-lettered message… Hard incidents get 3–4, chosen to mimic the categories the real cause is easiest to confuse with, and placed close to onset.
- **Not winnable by heuristic.** Every incident has error-level symptoms that aren't evidence, so "cite every ERROR" loses precision; in about a third, the first ERROR line isn't evidence at all.
- **Honest ambiguity.** Where a careful engineer could defend a second category (a config change shipped in a deploy, a third party that hangs rather than errors), the label lists it in `acceptableCauses` and the explanation says why the primary is better. 10 of the 48 are ambiguous like this.

## Layout

| Path | What |
|---|---|
| [`src/types.ts`](src/types.ts) | Zod schema = single source of truth. Incident, log line, root-cause categories, verdict. TS types are `z.infer`red from it. |
| [`src/tools.ts`](src/tools.ts) | Deterministic log access (`listServices`, `searchLogs`, `getContext`, `correlateTrace`) + `loadIncident`. Pure over the log array. |
| [`src/prompts.ts`](src/prompts.ts) | Versioned prompts (system prompt + opening message). Old versions are never edited; every run records which one it used. |
| [`src/agent.ts`](src/agent.ts) | The agent on Steadfast: its tools, budgets and model settings, and a finished run read back as a trace, token usage and how it ended. |
| [`src/cli.ts`](src/cli.ts) | Triage one incident, print the trace + verdict + a ground-truth check. |
| [`src/generator/`](src/generator/) | Seeded synthetic incident generator: topologies, scenarios per root cause, background noise, red herrings. |
| [`incidents/generated/`](incidents/generated/) | The 48-incident labeled **dev set** + `manifest.json` (category, difficulty, scenario, size per incident). Committed; regenerated byte-for-byte from the seed. Prompts are tuned against it. |
| [`incidents/test/`](incidents/test/) | The 48-incident **held-out test set**: another seed, every scenario on a different topology. Only used to check a finished candidate. |
| [`incidents/sample-001-…`](incidents/sample-001-payment-timeout.json) | The original hand-built incident. |
| [`scripts/test-tools.ts`](scripts/test-tools.ts) | Unit tests for the deterministic layer — **no API key required**. |
| [`scripts/test-generator.ts`](scripts/test-generator.ts) | Dataset checks: balance, determinism, label consistency, no answer leakage. |
| [`src/eval/`](src/eval/) | Scorer, aggregation, bootstrap intervals and paired comparisons, pricing, report rendering, and the no-LLM keyword baseline. |
| [`scripts/eval.ts`](scripts/eval.ts) | Runs a model over the dataset and writes a run directory under [`results/runs/`](results/runs/), with a recording of each incident's run. `--replay` and `--rehearse` check a change against those recordings, for free. |
| [`src/eval/replay.ts`](src/eval/replay.ts) | A run's recordings as Steadfast eval cases, scored by log-triage's own scorer. |
| [`scripts/test-eval.ts`](scripts/test-eval.ts) | Scorer, calibration, interval, report and runner checks. |
| [`scripts/compare.ts`](scripts/compare.ts), [`scripts/rescore.ts`](scripts/rescore.ts) | Paired run comparison; rebuild summaries and reports from saved scores. Both free. |
| [`scripts/export-site-data.ts`](scripts/export-site-data.ts) | `npm run export:site`: writes the showcase page's numbers and replays from the committed runs, so no figure on the page is typed by hand. |
| [`site/`](site/) | The showcase page (Vite + React). `cd site && npm run dev`; deploy notes in [`site/DEPLOY.md`](site/DEPLOY.md). |
| [`scripts/test-agent.ts`](scripts/test-agent.ts) | The agent driven by a scripted fake client through Steadfast's adapter — every failure path, resuming from a journal, **no API key**. |

## Running it

```bash
npm install
```

Run the tests for the tools, the generator, the agent loop and the scorer (no API key needed):

```bash
npm test
```

Regenerate the incident sets (deterministic; only needed after changing the generator):

```bash
npm run generate
```

```bash
npm run generate -- --test
```

Type-check:

```bash
npm run build
```

Run the agent on the sample incident (needs credentials):

```bash
export ANTHROPIC_API_KEY=sk-ant-...   # or `cp .env.example .env` and fill it in
npm run triage                        # defaults to incidents/sample-001-payment-timeout.json
npm run triage -- incidents/generated/gen-023.json
```

Override the model (the eval sweeps this later):

```bash
TRIAGE_MODEL=claude-haiku-5-5 npm run triage
```

Default model is `claude-opus-5-5`, with prompt `v3`. `TRIAGE_PROMPT=v1` picks another prompt version, and `TRIAGE_EFFORT=low|medium|high|xhigh|max` sets the effort level (unset = the model's default).

## Roadmap

- [x] **Phase 0** — incident schema, deterministic tools, agent loop, one hand-built incident, CLI.
- [x] **Phase 1** — synthetic incident generator (40–60 labeled cases across all root-cause categories, with red herrings and ambiguous/multi-cause incidents so the eval isn't trivially winnable).
- [x] **Phase 2** — harden the loop (budgets, retries, parallel-tool handling).
- [x] **Phase 3** — **eval harness**: scorer (root-cause top-1/top-3, evidence precision/recall, calibration, cost/latency), committed run results.
- [x] **Phase 4** — iterate prompt + retrieval strategy against the eval, with a held-out test set and a before/after history ([ITERATIONS.md](results/ITERATIONS.md)).
- [x] **Phase 5** — model matrix (Haiku / Sonnet / Opus × effort): accuracy vs. cost, with bootstrap intervals and paired comparisons.
- [x] **Phase 6** — showcase page (metrics, model comparison, recorded investigation replays, the iteration story), with an S3 + CloudFront deploy.
- [x] **Phase 7** — harder incident set (generator v2: quiet causes, paraphrased evidence, long haystacks, loud and timed decoys, lookalike events, concurrent incidents) and the model comparison re-run on it, with repeated runs for run-to-run variance. The models still weren't separated on diagnosis. See [harder incidents](#harder-incidents-phase-7) and [docs/milestone-7.md](docs/milestone-7.md).
- [x] **Phase 8** — on [Steadfast](https://github.com/Fours/steadfast): durable runs, recordings of the v2 test set on Haiku 5.5, and replay and rehearsal of every change for free. See [On Steadfast](#on-steadfast-phase-8).
