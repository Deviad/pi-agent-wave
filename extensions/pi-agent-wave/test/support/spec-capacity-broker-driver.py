"""Offline end-to-end driver for marked planner capacity recovery in broker.proposal.

Only provider subprocess executable, process-session draft begin, draft publish and activity fd
writer are stubbed. Real subprocess runs the provider script; real assistant_message, vm_proposal
decode, vm-tools.mjs subprocess validation, vm_broker recovery loop, spec-correction-claim.mjs
bridge, durable claim and full plan verifier all execute on disk.
"""
import contextlib
import fcntl
import json
import os
import stat
import subprocess
import sys
import time
import traceback
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import vm_broker as broker  # noqa: E402
from vm_diagnostic import TERMINAL_FAILURE, settlement_code  # noqa: E402
from vm_proposal import ProposalDeadline, Rejection  # noqa: E402

cfg = json.loads(sys.stdin.read())
provider, model = cfg.get('model', 'offlinefixture/fixture').split('/', 1)
transport = cfg.get('transport', 'native')
sequence = cfg['sequence']

root = Path(cfg['root'])
root.mkdir(parents=True, exist_ok=True)
evidence = root / 'evidence'
evidence.mkdir(mode=0o700, exist_ok=True)
default_claims_dir = (cfg.get('workflow') or {}).get('specificationCorrection', {}).get('directory')
claims_dir = Path(cfg['claimsDir']) if cfg.get('claimsDir') else (Path(default_claims_dir) if default_claims_dir else root / 'claims')
claims_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

state_path = root / 'provider-state.json'
lock_path = root / 'provider-state.lock'
if not state_path.exists() and cfg.get('resetState', True):
    state_path.write_text(json.dumps({'calls': 0}))
sys_log = root / 'systems.jsonl'

STUB = root / ('stub-native.py' if transport == 'native' else 'stub-json.py')
STUB.write_text(f'''#!{sys.executable}
import fcntl, json, sys
from pathlib import Path
state_path = Path({str(state_path)!r})
lock_path = Path({str(lock_path)!r})
seq = json.loads({json.dumps(sequence)!r})
with open(lock_path, 'a') as lock:
    fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
    state = json.loads(state_path.read_text()) if state_path.exists() else {{'calls': 0}}
    idx = state['calls']
    state['calls'] = idx + 1
    state_path.write_text(json.dumps(state))
    fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
with open({str(sys_log)!r}, 'a') as log:
    fcntl.flock(log.fileno(), fcntl.LOCK_EX)
    argv = sys.argv
    sys_msg = argv[4] if {transport!r} == 'native' else (argv[argv.index('--system-prompt') + 1] if '--system-prompt' in argv else '')
    log.write(json.dumps({{'index': idx, 'system': sys_msg}}) + '\\n')
    fcntl.flock(log.fileno(), fcntl.LOCK_UN)
item = seq[min(idx, len(seq) - 1)]
if item.get('exitCode'):
    sys.exit(item['exitCode'])
tool = item.get('tool', 'submit_plan')
args = item['arguments']
provider = {provider!r}
model = {model!r}
if {transport!r} == 'native':
    msg = {{'role': 'assistant', 'provider': provider, 'model': model, 'stopReason': 'toolUse',
            'content': [{{'type': 'toolCall', 'id': f'call-{{idx}}', 'name': tool, 'arguments': args, 'rawArguments': json.dumps(args)}}]}}
else:
    msg = {{'role': 'assistant', 'provider': provider, 'model': model, 'stopReason': 'stop',
            'content': [{{'type': 'text', 'text': json.dumps({{'name': tool, 'arguments': args}})}}]}}
sys.stdout.write(json.dumps({{'type': 'message_end', 'message': msg}}) + '\\n')
''')
STUB.chmod(0o755)

if cfg.get('bareClaimHex'):
    bare = claims_dir / f"spec-correction-{cfg['bareClaimHex']}"
    fd = os.open(str(bare), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)

if cfg.get('barrierFile'):
    deadline = time.monotonic() + 15
    while not Path(cfg['barrierFile']).exists():
        if time.monotonic() > deadline:
            raise SystemExit('barrier timeout')
        time.sleep(0.01)

workflow = dict(cfg['workflow'])
spec = dict(attempt=cfg.get('attempt', 'attempt-one'), source={}, owned=[], readOnly=True,
            graphNode=cfg.get('graphNode', 'thinker_plan'),
            model=f'{provider}/{model}', thinking=None, pi=str(STUB), providerNode=str(STUB), schemaNode='node',
            workflow=workflow)

class FakeDiag:
    def __init__(self):
        self.records = []

    def spec_recovery(self, **kwargs):
        self.records.append(kwargs)

    def provider_request(self, **kwargs):
        return ('diag-call', 'diag-req')

    def _has_visible_text(self, message):
        return True

    def __getattr__(self, name):
        return lambda *a, **k: None

fake_diag = FakeDiag()
orig_bridge = broker.run_spec_bridge
admissions = []
capacity_claims = []

def recording_bridge(*args, **kwargs):
    res = orig_bridge(*args, **kwargs)
    payload_arg = args[1] if len(args) > 1 and isinstance(args[1], dict) else {}
    op = payload_arg.get('op')
    if op == 'admit':
        admissions.append({'input': payload_arg.get('admission'), 'result': res})
    elif op == 'capacity-claim' and isinstance(res, dict):
        capacity_claims.append({k: res.get(k) for k in ('action', 'code', 'disposition')})
    if cfg.get('injectOversizedVerifiedCanonical') and op == 'verify' and isinstance(res, dict) and res.get('ok') is True:
        # Test-only bridge fault: return a JSON-valid oversized canonical string to exercise broker's own read-bound guard.
        return dict(res, canonical=res['canonical'] + ' ' * 200000)
    return res

patches = [
    patch.object(broker, 'begin', return_value={}),
    patch.object(broker, 'publish', side_effect=lambda *a, **k: None),
    patch.object(broker, 'activity', side_effect=lambda *a, **k: contextlib.nullcontext(None)),
    patch.object(broker, 'native_catalog', return_value=(transport == 'native')),
    patch.object(broker, 'run_spec_bridge', new=recording_bridge),
]
if cfg.get('captureSpecDiag'):
    patches.append(patch.object(broker, '_DIAG', fake_diag))

faults_injected = []
if any(isinstance(item, dict) and item.get('fault') for item in sequence):
    orig_ask = broker.ask

    def scripted_ask(*args, **kwargs):
        with open(lock_path, 'a') as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            state = json.loads(state_path.read_text()) if state_path.exists() else {'calls': 0}
            idx = state['calls']
            item = sequence[min(idx, len(sequence) - 1)]
            fault = item.get('fault') if isinstance(item, dict) else None
            if fault:
                state['calls'] = idx + 1
                state_path.write_text(json.dumps(state))
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        if fault:
            system_text = args[2] if len(args) > 2 else ''
            with open(sys_log, 'a') as log:
                log.write(json.dumps({'index': idx, 'system': system_text}) + '\n')
            faults_injected.append({'index': idx, 'fault': fault})
            if fault == 'stop':
                raise Rejection('stop')
            if fault == 'validator-failure':
                raise Rejection('validator-failure')
            if fault == 'deadline':
                raise ProposalDeadline()
            if fault == 'subprocess-timeout':
                raise subprocess.TimeoutExpired(cmd='scripted-fault', timeout=1)
            raise ValueError(f'unknown scripted fault: {fault}')
        return orig_ask(*args, **kwargs)

    patches.append(patch.object(broker, 'ask', new=scripted_ask))

result = None
error = None
provider_failure = False
settle = None
driver_exception = None
driver_traceback = None
with contextlib.ExitStack() as stack:
    for p in patches:
        stack.enter_context(p)
    try:
        result = broker.proposal(spec, [cfg.get('sourceText', 'source task')], None, None, evidence_path=evidence)
    except broker.ProviderFailure as exc:
        provider_failure = True
        error = str(exc)
    except ValueError as exc:
        error = str(exc)
        settle = settlement_code(exc)
    except BaseException as exc:
        driver_exception = type(exc).__name__
        driver_traceback = traceback.format_exc()[-2000:]

sends = json.loads(state_path.read_text())['calls'] if state_path.exists() else 0
systems = [json.loads(line) for line in sys_log.read_text().splitlines()] if sys_log.exists() else []
entries = sorted(claims_dir.glob('spec-correction-*')) if claims_dir.exists() else []
recovery_entries = sorted(claims_dir.glob('spec-recovery-*')) if claims_dir.exists() else []
record = {
    'error': error, 'providerFailure': provider_failure, 'settlementCode': settle,
    'driverException': driver_exception, 'driverTraceback': driver_traceback,
    'terminal': bool(settle and TERMINAL_FAILURE.search('VM execution failed: ' + settle)),
    'sends': sends, 'result': result, 'systemLengths': [len(s['system']) for s in systems],
    'systemHasLimitNote': ['1024' in s['system'] and '8192' in s['system'] and '32' in s['system'] for s in systems],
    'systemHasMeasuredOverflow': ['Measured output overflow' in s['system'] for s in systems],
    'systemHasUnchangedPreserve': ['byte-identically' in s['system'] for s in systems],
    'systemContainsForbiddenMarker': [cfg['forbiddenMarker'] in s['system'] for s in systems] if cfg.get('forbiddenMarker') else [],
    'systemBudgetReserve': ['Budget reserve active' in s['system'] for s in systems],
    'claimFiles': [p.name for p in entries],
    'claimModes': [oct(stat.S_IMODE(p.stat().st_mode)) for p in entries],
    'recoveryFiles': [p.name for p in recovery_entries],
    'recoveryModes': [oct(stat.S_IMODE(p.stat().st_mode)) for p in recovery_entries],
    'admissions': admissions,
    'capacityClaims': capacity_claims,
    'specDiag': fake_diag.records if cfg.get('captureSpecDiag') else [],
    'faultsInjected': faults_injected,
}
print(json.dumps(record))
