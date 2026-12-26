"""Offline broker composition only. No provider, guest or v1 entry point."""
from pathlib import Path

from .budget_ledger import BudgetLedger
from .service_client import ServiceClient


def open_session(run_dir, assignment, manifest, schemas, attached, *, run_limit, attempt_limit,
                 create=False, replaces=None):
    """All arguments are launcher-owned, never proposal fields.

    Use the same private run directory across workers. Only run initialization
    creates storage. A replacement needs a new explicit v2 attachment and the
    registered predecessor key. attached() must authenticate the live assignment
    and return its manifest and stable exchange callable on every authorization.
    """
    if (not isinstance(assignment, dict) or not isinstance(manifest, dict)
            or assignment.get('service_v2') is not True
            or assignment.get('evidenceOnly', False) is not False
            or assignment.get('offlineOnly', False) is not False
            or assignment.get('graph') != 'research' or assignment.get('node') not in ('search', 'source_search')
            or type(create) is not bool or (create and replaces is not None)):
        raise ValueError('ineligible service assignment')
    for key, field in [('run_id', 'run'), ('operation_id', 'operation'), ('acpx_attempt_key', 'attempt'),
                       ('graph', 'graph'), ('node', 'node')]:
        if key not in assignment or assignment[key] != manifest.get(field):
            raise ValueError('service assignment mismatch')
    ledger = BudgetLedger(Path(run_dir) / 'service-budget.sqlite', assignment['run_id'],
                          assignment['acpx_attempt_key'], {'service': run_limit},
                          {'service': attempt_limit}, create=create)
    return ServiceClient(ledger, manifest, schemas, attached, replaces=replaces)
