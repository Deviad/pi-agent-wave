# Wave handoff: distinguish VM proposal failures and repair the Pi text path

## Reopened at `71b8d8f` — US-006 UI retry failed after the smoke passed

**Current scope:** fix Wave's writable Pi text path. Keep the existing smoke result below as a baseline, not proof of multi-file reliability. Historical statements about no retries apply only before this follow-up. No further Legal Assistant dispatch or model change is authorized by this document.

Same run and UI operation as below, but attempt suffix `implementer:0:1:alibaba/deepseek-v4.1-flash:pi`. The operation-level diagnostic now identifies this retry, not `0:0`. Verified `workerExit.exited=true` and `VM provider invalid proposal (schema-policy then syntax)`. Manual collection retained no candidate; graph retry returned `exhausted=true`, `awaiting_user`. Do not infer the journeys worker's outcome from this.

### What the new evidence isolates

- [Pi text path](../extensions/pi-agent-wave/scripts/vm_broker.py#L56): unlike native Codex/Claude dispatch, Alibaba must emit a single JSON envelope as text. For `submit_changes`, both `answer` and `program` are required strings. Generating Python that writes TSX, CSS and locale JSON inside a JSON string adds escaping demands. **Unknown:** whether the failing calls were even submissions. Do not attribute this to model size, truncation, duplicate reads or escaping without evidence.
- [Decoder](../extensions/pi-agent-wave/scripts/vm_proposal.py#L58) accepted JSON and the outer envelope on the first rejection. [Normalizer](../extensions/pi-agent-wave/scripts/vm-tools.mjs#L41) cannot currently distinguish an unavailable tool from invalid arguments in the reported category. The later rejection failed JSON parsing. The [correction budget](../extensions/pi-agent-wave/scripts/vm_broker.py#L145) spans the loop; intervening valid turns are possible.
- Offline probe at `71b8d8f`: called `vm_proposal.decode` with `native=False`, one text block, `stopReason=stop`, writable `implement`, `reads=0`, checks off and no services. `read_files` with empty reads and `submit_changes` missing `program` each returned `schema-policy`; incomplete `{"name":` returned `syntax`; a serialized `submit_changes` with `answer` and a quoted multiline-safe Python string was accepted. No program executed. These are synthetic controls, not recovered replies.

### Next work and acceptance

Update product and specification before behavior changes. Keep the original bounds, validation, VM isolation and frozen routes.

- [ ] Add failing offline Pi event fixtures for unavailable tool versus missing required field, followed by invalid syntax; also test valid reads between failures. Carry fixed reason codes, turn index, remaining capability counts, offered-tool class or `unknown`, and coarse response-size bucket through capture. Never log arbitrary names, arguments, source, reply text or parser excerpts. Test redaction with canaries.
- [ ] Give a trusted correction specific to the violation using only currently offered schemas. Verify that indexed reads and checks cannot leave stale capability instructions. Compare the rendered prompt with the actual validator. No substring salvage, extra execution authority or unbounded retries.
- [ ] Rehearse a disposable indexed multi-file UI fixture with reads, a check, non-ASCII labels, nested quotes, newlines and backslashes. Compare a tiny edit and realistic TSX/CSS/JSON edits under the same policy. Assert exact candidate bytes and no unowned changes. Test invalid→valid and invalid→invalid; invalid proposals must never execute. Preserve native planner coverage.
- [ ] If authorized separately, run the realistic fixture through the same Alibaba model. Record safe turn diagnostics and candidate evidence. If failures concentrate in final serialization, evaluate provider-supported constrained output or smaller independently validated edits rather than assuming either is available. If they occur before submission, repair the demonstrated capability or argument mismatch first.
- [ ] Report the verified cause or explicitly mark it unknown. The earlier `screen.py` smoke is not this acceptance test. Return to the owning supervisor for separate US-006 retry authorization.

**Open · observed at `accb47a` · Legal Assistant US-006, Documents screen**

The Codex planner produced an accepted plan after the structured-proposal update. The Alibaba UI implementer still failed before candidate capture. **`object then object` does not mean two concatenated objects.** It describes two failed validations in the broker's correction loop. The original cause is unknown. Do not relax validation to make this case pass.

## Incident and recovery boundary

- Run `run_9bf91333-8429-413b-b931-96b1c89900c8`, branch `feature/matter-documents/us-006`, default disposable VM. Planner `openai-codex/gpt-6.3-astra` succeeded on the native path; that does not verify the text path.
- UI operation `op_6ffc5672-7545-4fd4-a980-2da9698dc481`, attempt suffix `implementer:0:0:alibaba/deepseek-v4.1-flash:pi`. Sibling journeys operation `op_50125833-9858-4cea-bbf7-c2d5f41c045a` is separate; do not infer its outcome or relaunch it.
- Local diagnostic (do not commit): `~/.local/share/delegate-graph/evidence/run_9bf91333-8429-413b-b931-96b1c89900c8/failure-op_6ffc5672-7545-4fd4-a980-2da9698dc481.json`. Confirmed `workerExit.exited=true`, `reason=VM provider invalid proposal JSON (object then object)`.
- Manual `collect` retained no candidate. `retry` returned `classification=unclassified`, `retry=null`, `exhausted=true`, `awaiting_user`. No UI integration. The supervisor stopped here, not at a successful retry. No more attempts authorized by this handoff.

## Why the failure is ambiguous

1. [vm_broker.py](../extensions/pi-agent-wave/scripts/vm_broker.py#L51) uses native calls for Claude Code and Codex; Alibaba goes through Pi JSON events and is asked for a single text envelope with `name` and `arguments`.
2. [vm_proposal.py](../extensions/pi-agent-wave/scripts/vm_proposal.py#L19) checks duplicate keys, block cardinality/type, stop reason, native argument integrity and [schema normalization](../extensions/pi-agent-wave/scripts/vm-tools.mjs). Several distinct errors use `JSONDecodeError(..., '{}', 0)`. Even real syntax errors can start with `{`.
3. [response_shape](../extensions/pi-agent-wave/scripts/vm_broker.py#L82) looks only at the first character of `error.doc`. [proposal](../extensions/pi-agent-wave/scripts/vm_broker.py#L149) adds a generic correction once, then reports only shapes. `corrected` lives outside the loop, so successful intermediate reads/checks can separate the two failures. The message does not establish that the same call failed twice.

## Reproduction without credentials, VM or live requests

Run from the Wave checkout with its Node dependencies available. This reproduces the diagnostic collision, **not** the unknown provider reply. Executed locally against `accb47a`:

```sh
cd extensions/pi-agent-wave/scripts
python3 -B - <<'PY'
import vm_proposal as p, vm_broker as b,json,time
for text in ['{"name":"not_offered","arguments":{}}','{"name":"a","name":"b"}','{"name":']:
 try: p.decode({},time.monotonic()+10,dict(node='implement',readOnly=False,reads=0,check=False,services=[]),dict(content=[dict(type='text',text=text)],stopReason='stop'),False)
 except json.JSONDecodeError as e: print(e.msg,b.response_shape(e.doc))
PY
```

Observed:

```text
tool schema mismatch object
duplicate key object
Expecting value object
```

## Proposed work, in order

Update [product.md](../product.md) and [specification.md](../specification.md) before changing behavior. Keep the diagnostic change separate from any provider-specific repair.

1. **Red test first:** extend [test_dispatch.py](../extensions/pi-agent-wave/test/support/vm/test_dispatch.py#L34) with mocked Pi `message_end` events through the broker, not only native calls. Include the examples above, multiple blocks, non-stop termination, wrong envelope and valid JSON rejected by the current policy. Include a successful read between invalid turns.
2. **Preserve the reason at the validation site.** Carry bounded, allowlisted categories for each failure through the broker and [diagnostic filter](../extensions/pi-agent-wave/scripts/vm_diagnostic.py) to retained evidence and supervisor output. Distinguish syntax, duplicate key, block/stop condition, argument integrity, schema/policy rejection and internal validator failure. Do not forward arbitrary exception text, tool names, provider output, source, paths from model output or credentials. Test with secret canaries. Preserve old diagnostics for historical runs.
3. **Make the existing correction actionable.** Give a trusted category-specific hint and the currently offered envelope; never echo rejected content. Keep the bounded correction budget and deadline. Verify the prompt and schema agree for writable `implement` with indexed reads, optional checks and final submission. If a valid envelope is rejected, fix the proven mismatch with a minimal sanitized fixture. Do not assume truncation or a schema bug from this incident.
4. **Fail closed.** Test invalid→valid (exactly one validated action), invalid→invalid (both reasons retained, no invalid action or candidate), and native planner regression. No JSON substring salvage, implicit tool selection, expanded permissions, model switch, retry policy change or VM bypass. Keep host execution, staging and settlement boundaries unchanged.

## Acceptance and return to Legal Assistant

- [x] The offline examples produce distinguishable safe diagnostics through the actual capture path. Regression tests cover the correction budget, redaction and both provider paths.
- [x] A disposable, authorized Pi text-path writable smoke test on `alibaba/deepseek-v4.1-flash` produces a validated candidate with only the expected owned edit. If it fails, report the specific category and keep the provider fix open. A passing planner alone is insufficient.
- [x] Report revision, commands, observed results and unverified items. Do not claim recovery of the original UI work; no candidate was retained.
- [ ] Only after operator approval, have the owning Legal Assistant supervisor recheck the parked run and sibling state. If still applicable, use `resolve` with decision `retry` for the failed operation, then `next` and its frozen dispatch. Preserve the accepted plan, VM binding and unrelated stashed work. Verify integration and US-006 separately in Legal Assistant; do not tick PRD boxes based on Wave tests.

## Offline verification on `accb47a` plus working-tree changes

The failing Pi fixture reproduced `object then object` before the fix. Mocked Pi events through the broker RPC and terminal capture filter now distinguish `schema-policy then duplicate-key` across an intervening read, `syntax then schema-policy`, `blocks then envelope` and non-completion. One correction can lead to a validated read, check and submission. A real ACPX session with a synthetic provider retained `syntax then syntax` and proved closure. Historical labels remain readable. No specific provider mismatch was established.

From `extensions/pi-agent-wave`, export `WAVE_TEST_IMAGE_DIR=$HOME/.cache/pi-agent-wave` and `WAVE_TEST_RUNTIME_DIR=$HOME/.cache/pi-agent-wave`. `PI_TEST_SCRATCH=$HOME scripts/test-vm.sh` passed typecheck and reached the runner timeout during `test_home_create`. Resumed with `python3 -I -B test/support/vm/test_dispatch.py -v Dispatch.test_home_create Dispatch.test_interactive_node Dispatch.test_online_service_and_binary Dispatch.test_operations_checkpoint Dispatch.test_operator_catalog_session Dispatch.test_review MandatoryVM StoppedCollection`. Combined: 125 passed, zero failed, one network opt-in skip. `git diff --check` clean. No parked operation, sibling or Legal Assistant checkout touched.

Subsequent disposable smoke (`accb47a` plus these edits): the offline rehearsal and real Pi CLI against loopback synthetic completions each staged exactly `screen.py` with the expected six bytes, leaving the synthetic checkout clean. The authorized live Alibaba attempt exited 2 before candidate settlement. The temporary smoke harness queried the stream after cleanup and lost the diagnostic. Cause unknown; do not infer invalid JSON or an authentication failure. Corrected the harness to capture the allowlisted reason before settlement and verified it with a synthetic HTTP 401 (`stop` at capture and settlement). A second authorized live attempt after a passing rehearsal exited 2 with no candidate. Before cleanup, `vm_provider_failure` returned no recognized category; settlement raised `DelegateError` following `FileNotFoundError`. The disposable root was removed. A separate offline forced Pi CLI exit 1 reproduces this symptom: `VM execution failed: CalledProcessError` is outside the provider filter. This does not identify the live cause. The temporary harness now categorizes known execution errors separately from missing captures. Live acceptance remains open.

## Duplicate-read fix (uncommitted on `accb47a`)

The regression failed at `append_slice` before the fix. Exact repeats now reuse the supplied slice and trigger a reminder; every request consumes read budget. Distinct overlapping offsets still return their own text. The local synthetic provider replay (`python3 -I -B /tmp/wave-reasons.ooQvRdhf/loop.py twice`) exercised real Pi, ACPX and VM execution: read → duplicate → submit staged only the expected `screen.py` bytes, with no post-settlement failures. This is not a live DeepSeek acceptance run.

From `extensions/pi-agent-wave`, set both `WAVE_TEST_IMAGE_DIR` and `WAVE_TEST_RUNTIME_DIR` to `$HOME/.cache/pi-agent-wave`. `PI_TEST_SCRATCH="$HOME" scripts/test-vm.sh` passed typecheck, Node and the service, replay and transfer suites before the outer timeout during dispatch. Reran the entire dispatch suite with `python3 -I -B test/support/vm/test_dispatch.py -v`. Across completed suites: 126 passed, 1 network opt-in skip, no failures. `git diff --check` clean. No Legal Assistant recovery performed.

**Authorized live validation (2026-12-14):** From `extensions/pi-agent-wave`, rehearsed `python3 -I -B /tmp/wave-reasons.ooQvRdhf/loop.py twice` and ran `python3 -I -B /tmp/wave-reasons.ooQvRdhf/smoke.py live` on the same working tree. Live `alibaba/deepseek-v4.1-flash` read one slice, produced an invalid JSON reply, then successfully corrected it within the existing budget. Worker exit 0. The coding candidate contained only `screen.py` with exact bytes `after\n` (SHA-256 `7b9a72466d3960eb2aacccfc848939453490db0678bd4725def3f789b891c919`); original repository unchanged, no post-settlement failures, private root removed. The duplicate itself occurred in the rehearsal, not this live run. This does not establish the cause of the historical UI failure or recover the missing candidate.

## Traced DeepSeek reproduction

One further authorized disposable attempt traced only safe metadata. Both Pi calls exited 0 with completed, schema-valid proposals. The first requested two distinct valid slices. The second requested one known, in-bounds `(path, offset)` already seen. `scripts/vm_broker.py:106` rejected it in `append_slice` with `ValueError` outside the correction handler. No final submission, VM boot or candidate followed. The terminal `VM execution failed: ValueError` is not a recognized provider diagnostic. The real Pi CLI against loopback synthetic completions reproduced the failure on read → repeated read; read → submit staged the expected bytes. This establishes the traced smoke failure only, not the cause of the historical US-006 incident. No US-006 operation was retried.
