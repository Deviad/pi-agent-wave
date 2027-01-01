"""Isolated child worker for offline diagnostic replay.

Invoked with -I -B in an empty temporary cwd and a minimal PATH/TMPDIR/LANG env.
Parses/round-trips recorded provider responses and runs real proposal decode and
AST compile-only validation. Never executes submitted program code and never touches
the network, host credentials, graph storage or attempt journals.
"""
import ast
import hashlib
import json
import socket
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import vm_proposal  # noqa: E402

_NET = {'attempted': False}


def _deny_connect(*_args, **_kwargs):
    _NET['attempted'] = True
    raise OSError('network disabled in diagnostic replay worker')


socket.socket.connect = _deny_connect
socket.socket.connect_ex = _deny_connect
socket.create_connection = _deny_connect


def _compile_only(text):
    try:
        compile(text, '<diagnostic-replay>', 'exec', flags=ast.PyCF_ONLY_AST, dont_inherit=True)
        return {'syntaxOk': True, 'line': None, 'column': None, 'diagnostic': None, 'isolated': True}
    except SyntaxError as exc:
        return {
            'syntaxOk': False, 'line': exc.lineno, 'column': exc.offset,
            'diagnostic': str(exc.msg or 'SyntaxError')[:200], 'isolated': True,
        }
    except (ValueError, TypeError) as exc:
        return {'syntaxOk': False, 'line': None, 'column': None, 'diagnostic': str(exc)[:200], 'isolated': True}


def _replay_response(bundle_text, env_clean):
    out = {
        'responseParsed': False, 'serializationOk': False, 'decodeOk': False, 'decodeReason': None,
        'decodedSha256': None, 'proposalName': None, 'envClean': env_clean,
    }
    try:
        bundle = vm_proposal.parse(bundle_text)
        if not isinstance(bundle, dict) or 'message' not in bundle:
            out['decodeReason'] = 'envelope'
            return out
    except Exception:  # noqa: BLE001
        out['decodeReason'] = 'syntax'
        return out
    out['responseParsed'] = True
    message = bundle.get('message')
    policy = bundle.get('policy') if isinstance(bundle.get('policy'), dict) else {}
    native = bool(bundle.get('native'))
    try:
        ser = json.dumps(message, ensure_ascii=False, sort_keys=True, allow_nan=False)
        reloaded = vm_proposal.parse(ser)
        out['serializationOk'] = reloaded == message
    except Exception:  # noqa: BLE001
        out['serializationOk'] = False
    try:
        decoded = vm_proposal.decode({'schemaNode': 'node'}, time.monotonic() + 15.0, policy, message, native)
        out['decodeOk'] = True
        if isinstance(decoded, (dict, list)):
            out['decodedSha256'] = hashlib.sha256(
                json.dumps(decoded, ensure_ascii=False, sort_keys=True, allow_nan=False).encode('utf-8')
            ).hexdigest()
        try:
            blocks = [b for b in (message.get('content') or []) if isinstance(b, dict) and b.get('type') != 'thinking']
            for b in blocks:
                if b.get('type') == 'toolCall' and isinstance(b.get('name'), str):
                    out['proposalName'] = b['name']
                    break
            if out['proposalName'] is None and len(blocks) == 1 and blocks[0].get('type') == 'text':
                obj = vm_proposal.parse(blocks[0].get('text') or '')
                if isinstance(obj, dict) and isinstance(obj.get('name'), str):
                    out['proposalName'] = obj['name']
        except Exception:
            pass
    except vm_proposal.Rejection as exc:
        out['decodeOk'] = False
        out['decodeReason'] = exc.reason
    except vm_proposal.ProposalDeadline:
        out['decodeOk'] = False
        out['decodeReason'] = 'timeout'
    except Exception:  # noqa: BLE001
        out['decodeOk'] = False
        out['decodeReason'] = 'validator-failure'
    return out


def main():
    payload = json.loads(sys.stdin.read())
    env_clean = not any(k in __import__('os').environ for k in (
        'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DELEGATE_GRAPH_DB', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME',
    ))
    programs = {}
    for item in payload.get('programs') or []:
        r = _compile_only(item.get('text') or '')
        r['envClean'] = env_clean
        programs[str(item['id'])] = r
    responses = {}
    for item in payload.get('responses') or []:
        responses[str(item['id'])] = _replay_response(item.get('bundle') or '', env_clean)
    sys.stdout.write(json.dumps({
        'ok': True, 'programs': programs, 'responses': responses, 'networkAttempted': bool(_NET['attempted']),
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()
