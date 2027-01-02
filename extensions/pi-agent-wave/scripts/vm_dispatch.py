"""Prepare private ACPX broker invocation and consume stopped inventories at collection."""
import base64
from contextlib import contextmanager
import hashlib
from http.client import HTTPConnection, HTTPException
import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from stopped_tree import MAX_DISPATCH_SPEC, POLICY, check_paths, derive_delta, parents, rename_pairs, source_bytes
from vm_snapshot import projected_create_only, snapshot

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS.parent / 'lib'))
from vm.replay import recover
from vm.transfer import KERNEL, NODE, ROOTFS, boot, checked, prepare


def load_inputs(manifest):
    data = json.loads(manifest.read_bytes()) if manifest.exists() else {}
    if not isinstance(data, dict):
        raise ValueError('invalid VM input manifest')
    # Legacy names may include both envelope keys, but their values are base64 strings.
    if not isinstance(data.get('inputs'), dict):
        return data, None
    if set(data) != {'inputs', 'readableInputs'} or not isinstance(data['readableInputs'], dict) or not data['readableInputs']:
        raise ValueError('invalid readable input manifest')
    return data['inputs'], data['readableInputs']


def validate_readable_inputs(inputs, readable, resource, config):
    workflow = config.get('workflow', {})
    if (config['noTerminal'] or resource.get('vm_nat') or resource.get('host_services') or 'vm_command' in resource
            or 'adaptive' in workflow or 'implementation' in workflow or workflow.get('graph') == 'operations'
            or not isinstance(readable, dict) or not readable):
        raise ValueError('unsupported readable VM inputs')
    for name, identity in readable.items():
        if name not in inputs or not isinstance(identity, dict) or type(identity.get('bytes')) is not int:
            raise ValueError('invalid readable VM input')
        content = base64.b64decode(inputs[name], validate=True)
        if identity != {'bytes': len(content), 'sha256': hashlib.sha256(content).hexdigest()} or b'\x00' in content:
            raise ValueError('invalid readable VM input identity or text')
        content.decode('utf-8')
    return readable


def validate_inputs(inputs, evidence_only):
    if not isinstance(inputs, dict) or len(inputs) > 32 or (inputs and evidence_only):
        raise ValueError('unsupported VM inputs')
    remaining = 256 * 1024
    for name, value in inputs.items():
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}', name) or not isinstance(value, str):
            raise ValueError('invalid VM input')
        remaining -= len(base64.b64decode(value, validate=True))
        if remaining < 0:
            raise ValueError('VM inputs exceed 256 KiB')
    return inputs


RPC_ENV = {'WAVE_RPC_URL': 'http://127.0.0.1:{port}/exchange'}


def launch_service(root, service, *, interactive=False):
    from host_service_launcher import start_service
    name = service['name']
    collector = name == 'wave-collection'
    environment = {'PATH': '/usr/bin:/bin', 'HOME': str(root / name)} if interactive or collector else None
    headers = {}
    if collector:
        key = secrets.token_hex(32)
        environment['WAVE_COLLECTION_KEY'] = key
        headers['X-Wave-Collection'] = key
    return dict(start_service(service, root, environment=environment), headers=headers)


@contextmanager
def interactive_services(root, services):
    from host_service_launcher import stop_all, wait_ready, write_running
    running = {}

    def exchange(name, message):
        if (not isinstance(name, str) or name not in running or not isinstance(message, str)
                or len(message.encode()) > 4096):
            raise ValueError('invalid interactive service request')
        entry = running[name]
        if entry['process'].poll() is not None:
            raise ValueError('interactive service exited')
        connection = HTTPConnection('127.0.0.1', entry['port'], timeout=5)
        try:
            connection.request('POST', '/exchange', body=message.encode(), headers={'Content-Type': 'text/plain; charset=utf-8', **entry['headers']})
            response = connection.getresponse()
            data = response.read(4097)
            if response.status != 200 or len(data) > 4096 or entry['process'].poll() is not None:
                raise ValueError('invalid interactive response')
            return data.decode()
        finally:
            connection.close()

    try:
        for service in services:
            name = service['name']
            if (not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,54}', name) or name in running
                    or service['env'] != RPC_ENV):
                raise ValueError('invalid interactive service')
            entry = launch_service(root, service, interactive=True)
            running[name] = entry
            write_running(root, list(running.values()))
            if wait_ready(entry):
                raise ValueError('interactive service unavailable')
        yield exchange
    finally:
        if running:
            stop_all(root, list(running.values()))
            if (root / 'running.json').exists():
                raise ValueError('interactive service shutdown unconfirmed')


def service_inputs(root, services, inputs):
    from host_service_launcher import stop_all, wait_ready, write_running
    result = dict(inputs)
    for service in services:
        key = 'service-' + service['name']
        if (not re.fullmatch(r'service-[A-Za-z0-9][A-Za-z0-9_-]{0,54}', key) or key in result
                or service['env'] != {'WAVE_SNAPSHOT_URL': 'http://127.0.0.1:{port}/snapshot'}):
            raise ValueError('VM requires distinct snapshot services')
        result[key] = ''
    for service in services:
        entry = launch_service(root, service)
        try:
            write_running(root, [entry])
            if wait_ready(entry) or entry['process'].poll() is not None:
                raise ValueError('snapshot service unavailable')
            connection = HTTPConnection('127.0.0.1', entry['port'], timeout=5)
            try:
                connection.request('GET', '/snapshot', headers=entry['headers'])
                response = connection.getresponse()
                if response.status != 200 or entry['process'].poll() is not None:
                    raise ValueError('snapshot service failed')
                result['service-' + service['name']] = base64.b64encode(response.read(262145)).decode()
                validate_inputs(result, False)
            except HTTPException as error:
                raise ValueError('invalid snapshot response') from error
            finally:
                connection.close()
        finally:
            stop_all(root, [entry])
        if (root / 'running.json').exists():
            raise ValueError('snapshot service shutdown unconfirmed')
    return result


def operation_program(command, repo, spec):
    if (not isinstance(command, dict) or command.get('executable') not in ('python3', 'node')
            or not isinstance(command.get('cwd'), str) or Path(command['cwd']).resolve() != repo
            or spec['readOnly'] or spec['revision'] != 'vm-create-only'):
        raise ValueError('unsupported VM operation')
    node = command['executable'] == 'node'
    args = command.get('args')
    if (not isinstance(args, list) or not args or not all(isinstance(a, str) and '\0' not in a for a in args)
            or (node and not spec.get('node')) or len(json.dumps(args)) > 32768):
        raise ValueError('invalid VM argv or missing runtime')
    if args[0] in spec['inputs']:
        args = ['/inputs/' + args[0], *args[1:]]
    elif args[0] != ('-e' if node else '-c') or len(args) < 2:
        raise ValueError('operation requires an inline program or frozen input name')
    executable = '/usr/bin/node' if node else '/usr/bin/python3.12'
    return f'import os; os.execv({executable!r}, {[executable, *args]!r})'


def build_identity(revision, source, applied):
    frozen = json.dumps(source, sort_keys=True, separators=(',', ':')).encode()
    return {'revision': revision, 'snapshotSha256': hashlib.sha256(frozen).hexdigest(),
            'projectedPaths': sorted(item['path'] for item in applied or [] if item['revision'] == revision)}


def read_policy_from_config(config):
    value = config.get('readPolicy')
    if value is None:
        return None
    if (not isinstance(value, dict) or set(value) != {'version', 'repositoryBytes'}
            or type(value['version']) is not int or value['version'] != 1
            or type(value['repositoryBytes']) is not int or not (16384 <= value['repositoryBytes'] <= 4194304)):
        raise ValueError('invalid read budget policy')
    return {'version': 1, 'repositoryBytes': value['repositoryBytes']}


def apply_read_policy(spec, policy):
    if policy is None:
        return
    spec['readPolicy'] = dict(policy)
    adaptive = spec.get('adaptive')
    if isinstance(adaptive, dict) and isinstance(adaptive.get('plan'), dict):
        adaptive['plan'] = dict(adaptive['plan'], readBudgetBytes=policy['repositoryBytes'])


def configure(resource, config, images, thinking, node_executable, *, applied=None, inputs=None, readable_inputs=None):
    root = Path(resource['attempt_dir'])
    repo = Path(resource['base_dir'])
    pi = shutil.which('pi')
    if not pi or not images or not Path(images).is_absolute():
        raise ValueError('VM requires Pi and an absolute image directory')
    pin = resource.get('vm_generation')
    if pin is not None:
        from vm.prepared import allocate
        try:
            with allocate(Path(images) / 'generations', pin):
                pass
        except (OSError, ValueError) as error:
            raise ValueError('restore the pinned VM generation or prepare a compatible image for a new run') from error
    else:
        checked(Path(images) / 'Image', KERNEL)
        checked(Path(images) / 'noble-server-cloudimg-arm64-root.tar.xz', ROOTFS)
    if applied is not None and (config['noTerminal'] or not isinstance(applied, list)):
        raise ValueError('invalid VM integration projection')
    protected = []
    owned = [Path(p).relative_to(repo).as_posix() for p in resource['owned_paths']]
    check_paths(set(owned))
    build = resource.get('vm_build')
    expected_build = {'revision': resource['base_revision'], 'owned': owned}
    if isinstance(build, dict) and 'renames' in build:
        expected_build['renames'] = build['renames']
    if build is not None and build != expected_build:
        raise ValueError('VM build revision or ownership changed; verify HEAD and remove path aliases')
    if config['noTerminal']:
        if not resource['read_only'] or resource['owned_paths']:
            raise ValueError('VM evidence review cannot own paths')
        source = {}
    elif resource['base_revision'] == 'vm-create-only':
        if not resource['read_only'] and not resource['owned_paths']:
            raise ValueError('explicit VM output ownership required')
        source = {} if applied is None else projected_create_only(applied, resource['base_revision'])
    else:
        source = snapshot(repo, resource['base_revision'], clean=True, applied=applied, protected=protected,
                          build_owned=owned if build is not None else None)
    if set(owned).intersection(protected):
        raise ValueError('cannot edit protected executable text')
    spec = {'attempt': resource['acpx_attempt_key'], 'model': config['selectedModel'], 'revision': resource['base_revision'],
                'owned': owned, 'readOnly': resource['read_only'], 'policy': POLICY, 'source': source, 'thinking': thinking,
                'images': images, 'pi': pi}
    spec['graphNode'] = config['node']
    review_report = config.get('reviewReport')
    if review_report is not None:
        if config['node'] != 'review' or not isinstance(review_report, dict) or set(review_report) != {'revision', 'binding'} \
                or not isinstance(review_report['revision'], str) or not re.fullmatch(r'[0-9a-f]{64}', review_report['revision']) \
                or not isinstance(review_report['binding'], list) or len(review_report['binding']) != 7:
            raise ValueError('invalid review report context')
        spec['reviewReport'] = review_report
    if 'submissionVerification' in config:
        if config['submissionVerification'] is not True or resource['read_only'] or config.get('node') != 'implement':
            raise ValueError('invalid submission verification flag')
        spec['submissionVerification'] = True
    if 'workflow' in config:
        workflow = config['workflow']
        if (config['noTerminal'] or not isinstance(workflow, dict) or set(workflow) - {'skillsDigest', 'pagesDigest', 'adaptive', 'implementation', 'implementationSpecVersion', 'specificationSource', 'specificationCorrection', 'specRecoveryPolicy'} != {'version', 'graph', 'inputBudget'}
                or type(workflow['inputBudget']) is not int or workflow['inputBudget'] <= 0
                or type(workflow['version']) is not int or workflow['version'] != 1
                or workflow['graph'] not in ('build', 'research', 'operations')):
            raise ValueError('invalid VM workflow')
        if 'specificationSource' in workflow and (not isinstance(workflow['specificationSource'], str) or 'implementationSpecVersion' not in workflow):
            raise ValueError('SPEC_UNSUPPORTED_MODE')
        if 'specificationCorrection' in workflow:
            correction = workflow['specificationCorrection']
            if (not isinstance(correction, dict) or set(correction) != {'directory', 'runId', 'operationId', 'scope'}
                    or not isinstance(correction['directory'], str) or not os.path.isabs(correction['directory'])
                    or not isinstance(correction['runId'], str) or not correction['runId']
                    or not isinstance(correction['operationId'], str) or not correction['operationId']
                    or not isinstance(correction['scope'], str) or not re.fullmatch(r'[a-f0-9]{64}', correction['scope'])):
                raise ValueError('SPEC_UNSUPPORTED_MODE')
        if 'specRecoveryPolicy' in workflow:
            from vm_broker import valid_spec_recovery_policy
            policy_recovery = workflow['specRecoveryPolicy']
            adaptive_spec = isinstance(workflow.get('adaptive'), dict) and workflow['adaptive'].get('implementationSpecVersion') == 1
            if (not valid_spec_recovery_policy(policy_recovery) or workflow['graph'] != 'build' or config['node'] != 'thinker_plan'
                    or not resource['read_only'] or 'specificationCorrection' not in workflow
                    or not ('implementationSpecVersion' in workflow or adaptive_spec)):
                raise ValueError('SPEC_UNSUPPORTED_MODE')
        if 'implementationSpecVersion' in workflow and (
                type(workflow['implementationSpecVersion']) is not int or workflow['implementationSpecVersion'] != 1
                or workflow['graph'] != 'build' or config['node'] != 'thinker_plan' or not resource['read_only']
                or 'adaptive' in workflow or 'implementation' in workflow):
            raise ValueError('SPEC_UNSUPPORTED_MODE')
        if 'adaptive' in workflow and (workflow['graph'] != 'build' or config['node'] != 'thinker_plan'
                                       or not isinstance(workflow['adaptive'], dict)):
            raise ValueError('invalid adaptive planner scope')
        if 'pagesDigest' in workflow:
            pages = config.pop('workflowPages')
            if hashlib.sha256(pages).hexdigest() != workflow['pagesDigest']:
                raise ValueError('workflow_pages_integrity')
            with (root / 'workflow-pages.json').open('xb') as private:
                os.fchmod(private.fileno(), 0o600)
                private.write(pages)
        if 'skillsDigest' in workflow:
            bundle = config.pop('workflowSkills')
            if hashlib.sha256(bundle).hexdigest() != workflow['skillsDigest']:
                raise ValueError('skill_integrity')
            with (root / 'workflow-skills.json').open('xb') as private:
                os.fchmod(private.fileno(), 0o600)
                private.write(bundle)
        if 'implementation' in workflow:
            import time
            workflow = dict(workflow)
            implementation = workflow.pop('implementation')
            if (workflow['graph'] != 'build' or config['node'] != 'implement' or resource['read_only']
                    or resource.get('host_services') or resource['base_revision'] == 'vm-create-only'
                    or implementation['owned'] != owned or not 1 <= config['timeoutSeconds'] <= 3600):
                raise ValueError('invalid adaptive implementation scope')
            from adaptive.budget_controller import attempt_seconds
            parent_seconds = attempt_seconds(implementation['plan']['stepWallMs'])
            if config['timeoutSeconds'] == 3600:
                config['timeoutSeconds'] = parent_seconds + 300
            spec['adaptive'] = dict(implementation, run=resource['run_id'], operation=resource['operation_id'],
                                    deadline=time.monotonic_ns() + min(config['timeoutSeconds'], parent_seconds) * 10**9)
            if 'callPolicy' in spec['adaptive'] or 'callPolicyDigest' in spec['adaptive']:
                from call_policy import call_policy_digest, validate_call_policy
                policy = validate_call_policy(spec['adaptive'].get('callPolicy'))
                if spec['adaptive'].get('callPolicyDigest') != call_policy_digest(policy):
                    raise ValueError('call_policy_invalid')
        spec['workflow'] = workflow
        if workflow['graph'] == 'build' and resource['base_revision'] != 'vm-create-only':
            spec['buildInput'] = build_identity(resource['base_revision'], source, applied)
            if not resource['read_only']:
                resource['vm_source_checks'] = 1
    apply_read_policy(spec, read_policy_from_config(config))
    if 'renames' in expected_build:
        if 'vm_source_checks' not in resource or 'adaptive' in spec or config['node'] != 'implement':
            raise ValueError('invalid rename assignment')
        rename_pairs(source, owned, protected, expected_build['renames'])
        spec['renames'] = expected_build['renames']
    spec['verdicts'] = config.get('verdicts')
    if pin is not None:
        spec['generation'] = pin
    spec['schemaNode'] = node_executable
    spec['agent'] = config['agent']
    spec['providerNode'] = node_executable
    spec['protected'] = protected
    spec['evidenceOnly'] = config['noTerminal']
    if resource.get('vm_nat') and not config['noTerminal']:
        spec['network'] = True
        if resource.get('vm_dns'):
            spec['resolver'] = resource['vm_dns']
    from vm.transfer import PIP, NODE_ARCHIVE
    for tool, filename, digest in [('pip', 'pip.whl', PIP), ('npm', 'node-v24.21.0-linux-arm64.tar.xz', NODE_ARCHIVE)]:
        package = Path(images) / filename
        if (pin is not None or package.exists()) and not config['noTerminal']:
            if pin is None:
                checked(package, digest)
            spec[tool] = digest
    spec['inputs'] = validate_inputs({} if inputs is None else inputs, config['noTerminal'])
    if readable_inputs is not None:
        spec['readableInputs'] = validate_readable_inputs(spec['inputs'], readable_inputs, resource, config)
    if resource.get('host_services'):
        service_root = root / 'snapshot-services'
        service_root.mkdir(mode=0o700)
        resource['host_services_root'] = str(service_root)
        attached = resource['host_services']
        interactive = [entry for entry in attached if entry['env'] == RPC_ENV]
        if interactive:
            if config['noTerminal'] or 'vm_command' in resource:
                raise ValueError('interactive services require ordinary VM workers')
            spec['interactive'] = [entry['name'] for entry in interactive]
            (service_root / 'rpc.json').write_text(json.dumps(interactive))
        spec['inputs'] = service_inputs(service_root, [entry for entry in attached if entry['env'] != RPC_ENV], spec['inputs'])
    node = Path(images) / 'node'
    if (pin is not None or node.exists()) and not config['noTerminal']:
        if pin is None:
            checked(node, NODE)
        spec['node'] = NODE
    if 'vm_command' in resource:
        spec['operation'] = operation_program(resource['vm_command'], repo, spec)
    if resource.get('workspace_tools', False) is not False:
        from capabilities.attempt_policy import attempt_methods
        if resource['workspace_tools'] is not True:
            raise ValueError('invalid workspace grant')
        spec['workspaceTools'] = True
        attempt_methods(spec)
    if len(json.dumps(spec)) > MAX_DISPATCH_SPEC:
        raise ValueError('VM request exceeds transport budget')
    if 'adaptive' in spec:
        from adaptive.replay_verifier import authority
        automatic = authority(spec)
        if 'repair' in automatic:
            from vm_broker import preflight_repair
            preflight_repair(root / 'vm.json', spec, [Path(config['promptFile']).read_text(encoding='utf-8')])
        resource['vm_adaptive'] = adaptive_binding(spec)
    try:
        from diag_emit import prepare_spec_diag
        diag_cfg = prepare_spec_diag(resource, config)
        if diag_cfg is not None:
            spec['diag'] = diag_cfg
            if len(json.dumps(spec)) > MAX_DISPATCH_SPEC:
                spec.pop('diag', None)
    except Exception:
        pass
    request = root / 'vm.json'
    request.write_text(json.dumps(spec))
    work = root / 'broker'
    work.mkdir(mode=0o700)
    proxy = root / 'acpx-vm'
    broker_args = [sys.executable, '-I', '-B', str(SCRIPTS / 'vm_broker.py'), str(request)]
    if 'readableInputs' in spec:
        from capabilities.attempt_binding import issue
        broker_args.extend(['--binding', issue(request, resource)])
    broker = shlex.join(broker_args)
    args = [sys.executable, '-I', '-B', str(SCRIPTS / 'vm_acpx.py'), config['acpxExecutable'], broker, config['agent']]
    proxy.write_text('#!/bin/sh\nexec ' + shlex.join(args) + ' "$@"\n')
    proxy.chmod(0o700)
    config['acpxExecutable'] = str(proxy)
    Path(resource['worker_config']).write_text(json.dumps(config))
    cancel = root / 'cancel-config.json'
    cancel.write_text(json.dumps(dict(json.loads(cancel.read_bytes()), cwd=str(work), acpxExecutable=str(proxy))))
    cmd = shlex.join([node_executable, '--experimental-strip-types', str(SCRIPTS / 'acpx-worker.ts')])
    Path(resource['worker_launcher']).write_text('#!/bin/sh\nset -eu\ncd ' + shlex.quote(str(work)) + '\nexec ' + cmd + '\n')
    Path(resource['worker_launcher']).chmod(0o700)
    resource['vm_request'] = str(request)


def check_proof(check):
    if (not isinstance(check, dict) or set(check) != {'program', 'output', 'status'}
            or type(check['status']) is not int or not -64 <= check['status'] <= 255
            or not isinstance(check['program'], str) or not 0 < len(check['program'].encode()) <= 32768
            or not isinstance(check['output'], str) or len(check['output']) > 4096):
        raise ValueError('invalid VM observation')
    return {'status': check['status'], 'programSha256': hashlib.sha256(check['program'].encode()).hexdigest(),
            'outputSha256': hashlib.sha256(check['output'].encode()).hexdigest()}


def adaptive_binding(spec):
    from adaptive.checkpoint_store import digest
    return digest(spec)


def partial_collect(resource):
    """Read only an already-stopped authenticated journal inventory for dead-worker partial recovery.

    Never boots a VM, never runs guest checks, never resolves or mutates the journal and never opens a
    guest-named path on the host. Returns a vmDelta-shaped dict or None when no owned edit exists.
    """
    import sqlite3
    from stopped_tree import encode_file, source_bytes, valid
    from vm.replay import digest

    request_path = Path(resource['vm_request'])
    spec = json.loads(request_path.read_bytes())
    if (spec.get('attempt') != resource['acpx_attempt_key']
            or spec.get('revision') != resource['base_revision']
            or spec.get('readOnly') or resource.get('read_only')
            or 'adaptive' in spec or 'vm_adaptive' in resource):
        raise ValueError('partial recovery requires non-adaptive owned VM attempt')
    owned = sorted(str(root) for root in spec.get('owned', []))
    if not owned:
        raise ValueError('partial recovery requires explicit owned roots')
    db_path = request_path.with_suffix('.db')
    if not db_path.is_file():
        raise ValueError('no stopped VM journal')
    conn = sqlite3.connect(db_path.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        row = conn.execute('SELECT binding, phase, tree, checksum FROM fixture WHERE id=1').fetchone()
    finally:
        conn.close()
    if not row or row[1] != 'stopped' or row[2] is None:
        raise ValueError('journal has no stopped inventory')
    binding, _, tree_json, checksum = row
    exec_path = request_path.with_suffix('.execution')
    exec_request = json.loads(exec_path.read_bytes())
    expected_binding = digest('vm-v3-authenticated', json.dumps(exec_request, sort_keys=True))
    if binding != expected_binding or checksum != digest(binding, tree_json):
        raise ValueError('journal checksum or binding mismatch')
    tree = json.loads(tree_json)
    if not isinstance(tree, dict):
        raise ValueError('journal inventory is not an object')
    source = spec.get('source') or {}
    edits = {}
    for path, encoded in sorted(tree.items()):
        if encoded is None or not isinstance(encoded, str):
            continue
        if not valid(path):
            raise ValueError('unsafe path in partial inventory')
        parts = path.lower().split('/')
        if '__pycache__' in parts or path.lower().endswith(('.pyc', '.pyo')):
            continue
        if not any(path == root or path.startswith(root + '/') for root in owned):
            continue
        data = base64.b64decode(encoded, validate=True)
        if len(data) > 4 * 1024 * 1024:
            continue
        if path in source and data == source_bytes(source[path]):
            continue
        edits[path] = encode_file(data)
    if not edits or len(edits) > 128:
        return None
    return {
        'attemptKey': spec['attempt'],
        'baseRevision': spec['revision'],
        'ownedPaths': owned,
        'edits': edits,
        'excluded': [],
        'policy': spec['policy'],
        'inputsDigest': hashlib.sha256(json.dumps(spec.get('inputs', {}), sort_keys=True).encode()).hexdigest(),
    }


def collect(resource):
    path = Path(resource['vm_request'])
    spec = json.loads(path.read_bytes())
    assigned = resource.get('vm_build') or {}
    if 'renames' in assigned or 'renames' in spec:
        if (not spec.get('renames') or assigned != dict(revision=spec['revision'], owned=spec['owned'], renames=spec['renames'])
                or resource.get('vm_source_checks') != 1 or 'adaptive' in spec or spec['readOnly']):
            raise ValueError('source assignment changed')
    if 'vm_adaptive' in resource or 'adaptive' in spec:
        from adaptive.chain_verifier import ChainVerifier
        from adaptive.step_executor import StepExecutor
        envelope = spec.get('adaptive')
        if (not envelope or adaptive_binding(spec) != resource.get('vm_adaptive') or spec['policy'] != POLICY
                or spec['readOnly'] or resource['read_only'] or spec.get('generation') != resource.get('vm_generation')
                or spec['attempt'] != resource['acpx_attempt_key'] or spec['revision'] != resource['base_revision']
                or envelope['run'] != resource['run_id'] or envelope['operation'] != resource['operation_id']
                or path.with_suffix('.execution').exists() or path.with_suffix('.cancel').exists()):
            raise ValueError('adaptive_attempt_mismatch')
        executor = StepExecutor(spec, envelope['checks'], None, lambda *_: False)
        chain = ChainVerifier(path.parent / 'adaptive', spec, envelope['plan'], executor).collect()
        resource['vm_checks'] = chain['checks']
        resource['vm_adaptive_answer'] = render_answers(chain)
        return collected_delta(resource, spec, chain['delta'])
    if (path.parent / 'adaptive').exists():
        raise ValueError('unexpected adaptive records')
    request = json.loads(path.with_suffix('.execution').read_bytes())
    expected_request = dict(spec, kind='execute', command=request['command'])
    if 'vm_command' in resource or 'operation' in spec:
        program = operation_program(resource.get('vm_command'), Path(resource['base_dir']), spec)
        if spec.get('operation') != program or request['command'] != program or 'checks' in request:
            raise ValueError('VM operational argv mismatch')
    if 'checks' in request:
        checks = request['checks']
        if spec.get('readableInputs'):
            resource['vm_inspection_v2'] = True
        if spec.get('evidenceOnly') or not isinstance(checks, list) or not 1 <= len(checks) <= (5 if spec.get('readableInputs') else 3):
            raise ValueError('invalid VM checks')
        expected_request['checks'] = checks
    if 'submission' in request:
        sub = submission_proof(request['submission'])
        if sub['program'] != request['command']:
            raise ValueError('VM attempt binding mismatch')
        expected_request['submission'] = sub
    if (request != expected_request or spec['policy'] != POLICY or spec.get('generation') != resource.get('vm_generation')
            or spec['attempt'] != resource['acpx_attempt_key'] or spec['revision'] != resource['base_revision']
            or spec['readOnly'] != resource['read_only']):
        raise ValueError('VM attempt binding mismatch')
    def verify(tree):
        if spec['readOnly']:
            expected = {p: base64.b64encode(source_bytes(text)).decode() for p, text in spec['source'].items()}
            if tree != {**expected, **dict.fromkeys(parents(set(expected)))}:
                raise ValueError('read-only inventory mismatch')
            return {'owned': {}, 'excluded': []}
        with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
            root = Path(tmp)
            def reproduce(name, text, cache, payload):
                if 'generation' in spec:
                    from vm.prepared import boot_generation
                    return boot_generation(Path(spec['images']), spec['generation'], kind='verify', name=name,
                                           source=text, cache=cache, payload=payload)
                if not (root / 'boot').exists():
                    prepare(root, Path(spec['images']))
                return boot(root, kind='verify', name=name, source=text, cache=cache, payload=payload)
            try:
                return derive_delta(spec['source'], spec['owned'], tree, reproduce, protected=spec.get('protected', []),
                                    renames=spec.get('renames'))
            except subprocess.TimeoutExpired as error:
                raise TimeoutError('VM verification timed out') from error
    result = recover(path.with_suffix('.db'), request, None, verify)
    if 'submission' in request:
        resource['vm_submission'] = submission_proof(request['submission'])
    resource['vm_checks'] = [check_proof(check) for check in request.get('checks', [])]
    return collected_delta(resource, spec, result)


def render_answers(chain):
    answer = '\n\n'.join(f'[{name}] {text}' for name, text in chain['answers'])
    if not answer or len(answer.encode()) > 32768:
        raise ValueError('adaptive_answer_overflow')
    return answer


def collected_delta(resource, spec, result):
    if 'vm_source_checks' in resource:
        from source_checks import inspect_delta
        if resource['vm_source_checks'] != 1 or spec['readOnly'] or 'buildInput' not in spec:
            raise ValueError('source assignment changed')
        reports = inspect_delta(Path(resource['vm_request']).parent, spec, result['owned'])
        resource['vm_source_reports'] = reports
        if any(row['status'] == 'invalid' for row in reports):
            raise ValueError('generated source invalid')
        if any(row['status'] == 'unavailable' for row in reports):
            raise ValueError('generated checker unavailable')
    if 'buildInput' in spec:
        resource['vm_snapshot_sha256'] = spec['buildInput']['snapshotSha256']
    delta = None if spec['readOnly'] else {
        'attemptKey': spec['attempt'], 'baseRevision': spec['revision'], 'ownedPaths': spec['owned'],
        'edits': result['owned'], 'excluded': result['excluded'], 'policy': spec['policy'],
        'inputsDigest': hashlib.sha256(json.dumps(spec.get('inputs', {}), sort_keys=True).encode()).hexdigest(),
    }
    if delta is not None and 'renames' in spec:
        delta['renames'] = spec['renames']
    return result['excluded'], delta



def _proof_text(value, max_bytes, label, allow_empty=True):
    if not isinstance(value, str) or (not allow_empty and not value) or '\0' in value:
        raise ValueError('invalid submission proof')
    if len(value.encode('utf-8')) > max_bytes:
        raise ValueError('invalid submission proof')
    return value


def _proof_hash(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{64}', value):
        raise ValueError('invalid submission proof')
    return value


def submission_proof(value):
    """Validate broker submission proof without executing anything."""
    import hashlib as _hl
    if not isinstance(value, dict) or set(value) != {'program', 'programSha256', 'status', 'output', 'outputSha256', 'checks'}:
        raise ValueError('invalid submission proof')
    program = _proof_text(value['program'], 32768, 'program', False)
    ph = _proof_hash(value['programSha256'])
    if _hl.sha256(program.encode('utf-8')).hexdigest() != ph or value['status'] != 0 or type(value['status']) is not int:
        raise ValueError('invalid submission proof')
    output = _proof_text(value['output'], 4096, 'output')
    oh = _proof_hash(value['outputSha256'])
    if _hl.sha256(output.encode('utf-8')).hexdigest() != oh:
        raise ValueError('invalid submission proof')
    checks_in = value['checks']
    if not isinstance(checks_in, list) or not 1 <= len(checks_in) <= 4:
        raise ValueError('invalid submission proof')
    checks = []
    for item in checks_in:
        if (not isinstance(item, dict) or set(item) != {'kind', 'command', 'commandSha256', 'status', 'output', 'outputSha256'}
                or item.get('kind') not in ('py_compile', 'unittest') or type(item.get('status')) is not int or item['status'] != 0):
            raise ValueError('invalid submission proof')
        cmd = _proof_text(item['command'], 2048, 'command', False)
        ch = _proof_hash(item['commandSha256'])
        co = _proof_text(item['output'], 4096, 'check output')
        coh = _proof_hash(item['outputSha256'])
        if _hl.sha256(cmd.encode('utf-8')).hexdigest() != ch or _hl.sha256(co.encode('utf-8')).hexdigest() != coh:
            raise ValueError('invalid submission proof')
        checks.append({'kind': item['kind'], 'command': cmd, 'commandSha256': ch, 'status': 0, 'output': co, 'outputSha256': coh})
    result = {'program': program, 'programSha256': ph, 'status': 0, 'output': output, 'outputSha256': oh, 'checks': checks}
    if len(json.dumps(result).encode('utf-8')) > 65536:
        raise ValueError('invalid submission proof')
    return result
