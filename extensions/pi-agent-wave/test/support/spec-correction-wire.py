"""Offline driver for marked planner correction allowance in vm_broker._proposal (no VM, no provider)."""
import json
import stat
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import vm_broker as broker  # noqa: E402
from vm_proposal import Rejection  # noqa: E402

scenario = sys.argv[1]
with TemporaryDirectory() as root:
    root = Path(root)
    evidence = root / 'evidence'
    evidence.mkdir(mode=0o700)
    claims_dir = root / 'graph-evidence' / 'run_live'
    spec = dict(attempt='attempt-one', source={}, owned=['settings.json'], readOnly=True, graphNode='thinker_plan',
                model='offline/fixture', thinking=None, pi='', providerNode='',
                workflow=dict(version=1, graph='build', inputBudget=200000, implementationSpecVersion=1,
                              specificationSource='Set the default locale in settings.json to en-GB.',
                              specificationCorrection=dict(directory=str(claims_dir), runId='run_live',
                                                           operationId='op_live', scope='b' * 64)))
    if scenario == 'uncertain-no-context':
        del spec['workflow']['specificationCorrection']

    calls = []

    def fake_ask(spec_arg, request, instructions, deadline, policy=None):
        calls.append(dict(instructions=instructions, policy=policy))
        if scenario == 'correction-recovers':
            if len(calls) == 1:
                raise Rejection('schema-policy', spec_code='SPEC_CASE_MISSING', unit_id='locale')
            return {'answer': '{"slices":[],"design":{"spans":[],"recipes":[]}}', 'program': ''}
        if scenario == 'uncorrectable':
            raise Rejection('schema-policy', spec_code='SPEC_AUTHORITY_CONFLICT')
        if scenario in ('second-invalid', 'uncertain-no-context'):
            raise Rejection('schema-policy', spec_code='SPEC_PHASE_MISMATCH', unit_id='locale')
        raise AssertionError(scenario)

    error = None
    result = None
    with (patch.object(broker, 'ask', fake_ask), patch.object(broker, 'begin', return_value={}),
          patch.object(broker, 'publish', side_effect=lambda *a, **k: None), patch.object(broker, 'activity', side_effect=lambda *a, **k: None)):
        try:
            result = broker.proposal(spec, ['Set the default locale in settings.json to en-GB.'], None, None, evidence_path=evidence)
        except ValueError as exc:
            error = str(exc)

    claims = sorted(claims_dir.glob('spec-correction-*')) if claims_dir.exists() else []
    modes = [oct(stat.S_IMODE(p.stat().st_mode)) for p in claims]
    out = dict(scenario=scenario, calls=len(calls), error=error, result=result, claims=len(claims), modes=modes)

    if scenario == 'correction-recovers':
        # A fresh attempt of the same logical operation must reuse (and find spent) the same allowance.
        spec2 = dict(spec, attempt='attempt-two')
        out['replayCalls'] = 0

        def replay_ask(*a, **k):
            out['replayCalls'] += 1
            raise Rejection('schema-policy', spec_code='SPEC_CASE_MISSING', unit_id='locale')

        with (patch.object(broker, 'ask', replay_ask),
              patch.object(broker, 'begin', return_value={}), patch.object(broker, 'publish', side_effect=lambda *a, **k: None),
              patch.object(broker, 'activity', side_effect=lambda *a, **k: None)):
            try:
                broker.proposal(spec2, ['Set the default locale in settings.json to en-GB.'], None, None, evidence_path=evidence)
            except ValueError as exc:
                out['replayError'] = str(exc)
        out['firstHintHasCode'] = 'SPEC_CASE_MISSING' in calls[1]['instructions'] and 'locale' in calls[1]['instructions']
    print(json.dumps(out))
