# Eval run `2026-12-01_claude-haiku-5-5_v3_low_v2-test`

Model **claude-haiku-5-5** · prompt **v3** · tools v3 · effort **low** · 48 incidents from `incidents/v2/test` · generator v2 seed `log-triage-v2-test` · commit `5a5b374`

## Headline

| top-1 | top-1 (lenient) | top-3 | evidence P / R | herring cites | ECE | Brier | cost / incident | p50 / p95 latency |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **96%** | 98% | 100% | 87% / 83% | 0.73 (12/48) | 0.14 | 0.04 | $0.0047 | 15.5s / 24.8s |

95% bootstrap intervals (resampling incidents): top-1 [90–100], lenient [94–100], evidence precision [82–91], recall [78–88], cost / incident [$0.0041–$0.0052]. To compare two runs on the same incidents, use `npm run compare`, which is much tighter.

Outcomes: 48 submitted, 0 budget exhausted, 0 no verdict, 0 refused, 0 API error. Total cost $0.22. Mean 7.9 turns, 8.4 tool calls, 101,018 tokens per incident.

*top-1 (lenient)* also accepts a labeled defensible alternative on ambiguous incidents. Evidence precision/recall compare the top hypothesis's cited lines with the labeled evidence. *Herring cites* is mean red-herring lines cited (incidents citing any). ECE/Brier measure how well top-1 confidence tracks correctness (lower is better). An incident without a verdict counts as wrong.

Concurrent incidents: 32 incidents also had a second, unrelated fault on another product's services. The agent cited its lines in 11 of them (mean 1.13 lines). Those lines aren't evidence, so citing them costs precision.

## By difficulty

| | n | top-1 | top-1 (lenient) | top-3 | evidence precision | evidence recall |
|---|---:|---:|---:|---:|---:|---:|
| easy | 16 | 100% | 100% | 100% | 86% | 93% |
| medium | 16 | 94% | 94% | 100% | 87% | 81% |
| hard | 16 | 94% | 100% | 100% | 88% | 76% |

## By root cause

| | n | top-1 | top-1 (lenient) | top-3 | evidence precision | evidence recall |
|---|---:|---:|---:|---:|---:|---:|
| dependency_timeout | 6 | 100% | 100% | 100% | 97% | 73% |
| resource_exhaustion | 6 | 100% | 100% | 100% | 84% | 81% |
| bad_deploy | 6 | 100% | 100% | 100% | 94% | 88% |
| config_error | 6 | 100% | 100% | 100% | 92% | 97% |
| poison_message | 6 | 100% | 100% | 100% | 90% | 75% |
| data_integrity | 6 | 100% | 100% | 100% | 77% | 86% |
| cascading_failure | 6 | 67% | 83% | 100% | 69% | 77% |
| external_outage | 6 | 100% | 100% | 100% | 93% | 88% |

## Calibration (top-1 confidence)

| confidence | n | mean confidence | accuracy |
|---|---:|---:|---:|
| 0.0–0.2 | 0 | — | — |
| 0.2–0.4 | 0 | — | — |
| 0.4–0.6 | 1 | 0.50 | 0% |
| 0.6–0.8 | 5 | 0.70 | 80% |
| 0.8–1.0 | 42 | 0.86 | 100% |

Confidently wrong (top-1 wrong at confidence ≥ 0.8): **0**.

## Confusion matrix

Rows are the labeled root cause; columns are the agent's top-1. `none` = no verdict.

| truth \ predicted | DT | RE | BD | CE | PM | DI | CF | EO | N |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| dependency_timeout (DT) | 6 | · | · | · | · | · | · | · | · |
| resource_exhaustion (RE) | · | 6 | · | · | · | · | · | · | · |
| bad_deploy (BD) | · | · | 6 | · | · | · | · | · | · |
| config_error (CE) | · | · | · | 6 | · | · | · | · | · |
| poison_message (PM) | · | · | · | · | 6 | · | · | · | · |
| data_integrity (DI) | · | · | · | · | · | 6 | · | · | · |
| cascading_failure (CF) | · | 1 | 1 | · | · | · | 4 | · | · |
| external_outage (EO) | · | · | · | · | · | · | · | 6 | · |

## Misses (2)

| incident | difficulty | scenario | predicted (confidence) | acceptable? | outcome |
|---|---|---|---|---|---|
| ht-006 | medium | cascading_failure/cache-stampede | resource_exhaustion (0.50) | no | submitted |
| ht-027 | hard | cascading_failure/retry-storm | bad_deploy (0.60) | yes | submitted |
