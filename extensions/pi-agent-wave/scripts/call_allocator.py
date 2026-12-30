"""Pure monotonic-ns lease allocator for one adaptive implementation step (PRD FR-2)."""
from call_policy import validate_call_policy

MS = 1_000_000


def _int_ns(value):
    return type(value) is int and 0 <= value <= 2**63 - 1


def allocate(policy, balance, now_ns, force_final):
    policy = validate_call_policy(policy)
    if not isinstance(balance, dict) or type(force_final) is not bool or not _int_ns(now_ns):
        raise ValueError('call_allocator_invalid')
    if not all(_int_ns(balance.get(key)) for key in ('step_end_ns', 'outer_end_ns', 'reserve_ns')):
        raise ValueError('call_allocator_invalid')
    if 'cancelled' in balance and type(balance['cancelled']) is not bool:
        raise ValueError('call_allocator_invalid')
    calls_left = balance.get('calls_left')
    if calls_left is not None and (type(calls_left) is not int or calls_left < 0):
        raise ValueError('call_allocator_invalid')
    # reserve_ns is the outer reserve subtracted once by the budget owner; finishReserveMs stays inside D.
    d_ns = min(balance['step_end_ns'], balance['outer_end_ns'] - balance['reserve_ns'])
    f_ns = d_ns - policy['finishReserveMs'] * MS
    l_ns = f_ns - policy['reapMaxMs'] * MS
    n_ns = l_ns - policy['finalMaxMs'] * MS - policy['reapMaxMs'] * MS
    min_useful = policy['minUsefulMs'] * MS
    result = lambda action, mode=None, dur=0, reason=None: dict(
        action=action, mode=mode, duration_ns=dur, deadline_ns=now_ns + dur, reason=reason)
    if balance.get('cancelled', False):
        return result('stop', reason='cancelled')
    if now_ns >= d_ns:
        return result('stop', reason='step.deadline')
    if calls_left is not None and calls_left < 1:
        return result('stop', reason='call.insufficient_capacity')
    normal_end = min(now_ns + policy['normalMaxMs'] * MS, n_ns)
    final_end = min(now_ns + policy['finalMaxMs'] * MS, l_ns)
    has_final_slot = calls_left is None or calls_left >= 1
    if not force_final and (calls_left is None or calls_left >= 2) and normal_end - now_ns >= min_useful:
        return result('normal', 'normal', normal_end - now_ns)
    if has_final_slot and final_end - now_ns >= min_useful:
        return result('final', 'final', final_end - now_ns)
    reason = 'step.deadline' if d_ns - now_ns < min_useful else 'call.insufficient_capacity'
    return result('stop', reason=reason)
