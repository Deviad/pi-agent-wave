# Source reliability comparison — completed subscription pilot

After the offline rehearsal, the operator approved a digest-frozen working snapshot in place of a clean commit. The matched rehearsal and live pin was `50dd3bf430d228ecb34f13757afb633c68288e99cf6776a505491b07254e6f95`. The pilot predates edited-rename support. Private evidence: `agent-output/source/pilot/` (`run.py`, `request.mjs`, `fake.ok`, `live.ok`, `live.rows`, per-request claims). Both routes used Pi openai-completions with native submit_changes, offline guest validation and execution. Latency sums include provider helper startup, not guest boot. Incremental cost recorded as zero under the operator-confirmed subscription, not a billing audit.

| Model | Exact results | Initial syntax failures | Transport changes | Corrections | Runtime failures | Provider failures | Inconclusive | Total provider ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `alibaba/deepseek-v4.1-flash-1214` | 4/4 | 0/4 | 0/4 | 0/4 | 0/4 | 0/4 | 0/4 | 9147 |
| `alibaba/qwen4-max` | 4/4 | 0/4 | 0/4 | 0/4 | 0/4 | 0/4 | 0/4 | 15083 |

No routing change is justified by these small synthetic samples. They do not reproduce the long historical submissions. Approval is spent. The original protocol below is not authorization for another request.

## Original offline design

`python3 -IB extensions/pi-agent-wave/test/support/source-comparison.py` emits the synthetic scoring sheet and asserts its totals. It makes no requests. The fake outcomes are not measurements. The task strings and JSON-encoded prompt live in that file. Pair every task once in alternating AB/BA order. Use the same empty repository fixture with `result.txt` as the sole owned path. Require exact final UTF-8 bytes and no other changes, not merely a parseable program.

A is `alibaba/deepseek-v4.1-flash-1214` (one successful separate smoke, not a comparison trial). Proposed B is `alibaba/qwen4-max`, not yet approved or confirmed available. Both are pinned Pi routes in `test/support/acpx-matrix-gate.mjs`; `lib/acpx-select.ts` selects the same adapter. That does not prove equal native-tool behavior. Cost is unknown; authorized comparison spend is zero. No approval request until both prices and availability are verified. Before requesting approval, record both exact catalog IDs, adapter versions and proposal protocols; pin one clean Wave commit, offline generation digest, tool schemas, model settings, time and token ceilings, fixture and prompt hashes and run order. Use one shared correction, no routing fallback, no services, no network in the guest and no private source. Only synthetic task data, standard tool instructions and bounded synthetic feedback may enter requests.

The offline sheet freezes the prompt and expected bytes by digest, the alternating schedule, compiler image and tool schema, with one repetition per task per model, one correction, a 90-second total provider ceiling per trial and 1024 output tokens per response. The private evidence index records the working source snapshot. A clean revision and independently checked cost ceiling are still required before any live trial. Reject a changed manifest rather than pooling trials across versions.

For each scheduled trial keep the first syntax result before correction, decoded source versus authenticated request comparison, whether a correction was used, exact-output verdict, runtime failure, provider failure, inconclusive flag, elapsed milliseconds and billed microcredits. Both corrected and initial failure can be true. Never infer a clean initial parse from a corrected success. Counts use scheduled trials per model as denominator; preserve unobserved trials as inconclusive and disclose missing measurements. Do not rank models on this small pilot.

Stop before live execution. A separate operator decision must cover both IDs, the enumerated data, paired tasks and repetitions, cost estimate, hard spend cap, limits and stop conditions. Stop on budget risk, unexpected route, ambiguous launch, evidence loss or transport divergence. Do not replay or substitute. No approval is implied by this plan.
