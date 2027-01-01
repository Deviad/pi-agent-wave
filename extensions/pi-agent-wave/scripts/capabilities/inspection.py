"""One serialized debit and replay boundary for local v2 inspection."""
import hashlib
import json
import threading
import time

from vm_progress import work_begin, work_complete


class Inspection:
    def __init__(self, source, check, deadline, inputs=None, outputs=None, *, workspace=None, retain=None, repository_bytes=131072, repeat_limit=3):
        if type(repository_bytes) is not int or repository_bytes <= 0:
            raise ValueError('invalid repository byte budget')
        if type(repeat_limit) is not int or repeat_limit <= 0:
            raise ValueError('invalid repeat limit')
        self.repository_budget = repository_bytes
        self.repeat_limit = repeat_limit
        self._zero_reads = 0
        self._served_keys = set()
        self.workspace = workspace
        self.retain = retain
        self.source = source
        self.check = check
        self.deadline = deadline
        self.inputs = inputs
        self.outputs = outputs
        self.repository = repository_bytes
        self.checks = 5 if check else 0  # sixth slot reserved for verification
        self.requests = {}
        self.lock = threading.Lock()
        self._scratch_revision = 0

    def deadline_at(self):
        """The shared inspection deadline as a wall-clock millisecond timestamp."""
        return time.time_ns() // 1_000_000 + max(0, int((self.deadline - time.monotonic()) * 1000))

    def balances(self):
        """Authoritative post-call balances from the shared ledger, never a replayed reply."""
        remaining = dict(repositoryBytes=self.repository, checks=self.checks,
                         milliseconds=max(0, int((self.deadline - time.monotonic()) * 1000)))
        if self.inputs:
            remaining['readBytes'] = self.inputs.remaining_bytes
        return remaining

    def delivery_bound(self, method, args):
        """UTF-8 workflow wire only. Cached replies are already in the prompt."""
        cached = self.requests.get(args['id'])
        if cached and cached[:2] == (method, args):
            return 0
        if method == 'workspaceRead':
            return 1024 + 6 * 8192
        if method == 'readFiles':
            size = 1024
            for item in args['reads']:
                offset = item['offset']
                text = self.source.get(item['read'], '')[offset:offset+8192]
                size += len(json.dumps(item)) + len(json.dumps(text, ensure_ascii=False).encode()) + 128
            return size
        if method == 'readInput':
            return 1024 + 6 * args['maxBytes']  # worst-case JSON control escapes
        return 4096 if method == 'readOutput' else 2048

    def invoke(self, method, args, *, validate=None):
        with self.lock:
            request = args['id']
            envelope = dict(version=2, id=request)

            def blocked(code, step):
                return dict(envelope, kind='blocked', code=code, nextStep=step)

            work_begin(method, deadline_at=self.deadline_at())
            result = None
            checks_before = self.checks
            failure = None
            replay = False
            try:
                if time.monotonic() >= self.deadline:
                    result = blocked('expired', 'Stop inspection.')
                    return result
                cached = self.requests.get(request)
                if cached:
                    if cached[:2] != (method, args):
                        result = blocked('request_conflict', 'Use a fresh ID.')
                        return result
                    replay = True
                    if cached[2]['kind'] in ('ok', 'partial') and method in ('readInput', 'readOutput'):
                        reader = self.inputs if method == 'readInput' else self.outputs
                        current = reader.invoke(args)
                        if current['kind'] != 'ok':
                            # Preserve the reader's partial reply, but do not count a new execution.
                            replay = current['kind'] == 'partial'
                            result = current
                            return result
                    result = cached[2]
                    return result
                if len(self.requests) >= 512:
                    result = blocked('budget_exhausted', 'Request storage full. Finish with existing evidence.')
                    return result
                if (method == 'runCheck' and validate and self.checks and 0 < len(args['check'].encode()) <= 32768
                        and not validate('runCheck', args['check'])):
                    result = blocked('invalid_request', 'Replace the rejected source.')
                    return None
                result = self._dispatch(method, args, envelope, blocked)
                result['remaining'] = dict(result.get('remaining', {}), **self.balances())
                self.requests[request] = (method, args, result)
                return result
            except Exception as error:
                failure = type(error)
                raise
            finally:
                # One outcome per dispatch, including denials and typed exceptions;
                # the original exception always propagates.
                kind = result.get('kind') if isinstance(result, dict) else None
                outcome = ('replayed' if replay else 'ok' if kind in ('ok', 'partial')
                           else 'blocked' if kind == 'blocked' else 'failed')
                try:
                    novelty = self._novelty(method, args, result, replay)
                except (LookupError, TypeError, ValueError, AttributeError):
                    # Comparison is optional; an unavailable descriptor cannot replace the reply.
                    novelty = None
                if outcome == 'failed':
                    novelty = dict(novelty or {}, launched=self.checks < checks_before, reason=failure)
                work_complete(method, outcome, novelty, self.balances())

    def _dispatch(self, method, args, envelope, blocked):
        if method != 'readFiles':
            self._zero_reads = 0
        if method == 'readInput':
            result = self.inputs.invoke(args)
        elif method == 'readOutput':
            result = self.outputs.invoke(args)
        elif self.workspace is not None and method in ('workspaceRead', 'workspaceEdit', 'workspaceRun'):
            if method == 'workspaceRun':
                if not self.checks:
                    result = blocked('budget_exhausted', 'No exploratory checks remain.')
                else:
                    from .workspace_command import check_program
                    command = args['argv'], args['cwd'], args['timeoutMs']
                    try:
                        check_program(*command)
                    except ValueError:
                        result = blocked('invalid_request', 'Use bounded printable arguments and a workspace directory.')
                    else:
                        self.checks -= 1
                        observation = self.workspace.run(*command)
                        result = dict(envelope, kind='ok', data=self.retain(observation))
            else:
                try:
                    if method == 'workspaceEdit':
                        digest = self.workspace.edit(args['path'], args['expectedDigest'], args['replacements'])
                        data = dict(digest=digest)
                    else:
                        data = self.workspace.read(args['path'], args['offset'])
                        count = len(data['text'].encode())
                        if count > self.repository:
                            raise BufferError
                        self.repository -= count
                    result = dict(envelope, kind='ok', data=data)
                except BufferError:
                    result = blocked('budget_exhausted', 'Repository bytes insufficient.')
                except ValueError:
                    result = blocked('workspace_rejected', 'Check ownership, path and current digest.')
        elif method == 'runCheck':
            if not self.checks:
                result = blocked('budget_exhausted', 'No exploratory checks remain. Finish with existing evidence.')
            elif not 0 < len(args['check'].encode()) <= 32768:
                result = blocked('invalid_request', 'Shorten the check program.')
            else:
                self.checks -= 1
                result = dict(envelope, kind='ok', data=self.check(args['check']))
        elif method == 'readFiles':
            raw = args.get('reads')
            positions = [(item['read'], item.get('offset')) for item in raw] if isinstance(raw, list) and all(isinstance(i, dict) and 'read' in i for i in raw) else []
            valid = bool(positions) and all(isinstance(k, str) and k in self.source and type(off) is int and 0 <= off < len(self.source[k]) for k, off in positions)
            novel = valid and any(pos not in self._served_keys for pos in positions)
            self._zero_reads = 0 if (novel or not valid) else self._zero_reads + 1
            try:
                pages = self._pages(args['reads'])
                if valid:
                    self._served_keys.update(positions)
                if not novel and valid:
                    result = dict(envelope, kind='ok', data=pages,
                                  note=f'No new content: all requested slices were already supplied ({self._zero_reads} repeat(s)). Reuse supplied slices.')
                else:
                    result = dict(envelope, kind='ok', data=pages)
            except ValueError:
                result = blocked('invalid_range', 'Use inventory keys and valid character offsets.')
            except BufferError:
                result = blocked('budget_exhausted', 'Repository bytes insufficient. Use existing slices or a smaller batch.')
        else:
            raise ValueError('unsupported inspection method')
        return result

    def _novelty(self, method, args, result, replay):
        """Bounded comparison facts only: hashed resource keys, ranges and digests.
        Never source text, paths or arguments; runs in cleanup so it must not raise."""
        if not isinstance(result, dict) or result.get('kind') not in ('ok', 'partial'):
            if replay or args.get('cursor') is not None:
                return None
            params = {name: value for name, value in args.items() if name not in ('id', 'version')}
            key = hashlib.sha256(json.dumps(params, sort_keys=True).encode()).hexdigest()
            return dict(key=key, revision=self._scratch_revision, reason=result.get('code') if result else None)
        data = result.get('data')
        if method in ('readInput', 'readOutput'):
            count = data.get('returnedBytes') if isinstance(data, dict) else None
            resource = ('input:' + str(args.get('key'))) if method == 'readInput' else (
                'output:' + str(args.get('handle')) + ':' + str(args.get('stream')))
            key = hashlib.sha256(resource.encode()).hexdigest()
            reader = self.inputs if method == 'readInput' else self.outputs
            resolve = getattr(reader, 'resolved_range', None)
            if resolve is None or type(count) is not int:
                return None
            return dict(signal='range', key=key, detail=resolve(args, count), empty=not count)
        if method == 'readFiles':
            items = []
            for page in data if isinstance(data, list) else []:
                if isinstance(page, dict) and page.get('returnedBytes'):
                    key = hashlib.sha256(('repository:' + str(page.get('path'))).encode()).hexdigest()
                    items.append((key, (page.get('offset'), page['returnedBytes'])))
            return dict(signal='ranges', items=items, empty=not items)
        if method == 'workspaceRead':
            text = data.get('text', '') if isinstance(data, dict) else ''
            key = hashlib.sha256(('workspace:' + str(args.get('path'))).encode()).hexdigest()
            return dict(signal='range', key=key, empty=not text,
                        detail=(args.get('offset'), len(text.encode()), data.get('digest')))
        if method == 'workspaceEdit':
            digest = data.get('digest') if isinstance(data, dict) else None
            if not replay and digest != args.get('expectedDigest'):
                self._scratch_revision += 1
            key = hashlib.sha256(('workspace:' + str(args.get('path'))).encode()).hexdigest()
            return dict(signal='edit', key=key, digest=digest, expected=args.get('expectedDigest'))
        if method in ('workspaceRun', 'runCheck'):
            status = data.get('status') if isinstance(data, dict) else None
            identity = repr((args.get('argv'), args.get('cwd'), args.get('timeoutMs'))) if method == 'workspaceRun' \
                else repr(args.get('check'))
            novelty = dict(signal='check', key=hashlib.sha256((method + ':' + identity).encode()).hexdigest(),
                           revision=self._scratch_revision if method == 'workspaceRun' else 0)
            novelty['class'] = 'zero' if type(status) is int and status == 0 else 'nonzero' if type(status) is int else 'unknown'
            return novelty
        return None

    def _pages(self, reads):
        left = self.repository
        pages = []
        for item in reads:
            key, offset = item['read'], item['offset']
            source = self.source.get(key, '')
            if type(offset) is not int or not 0 <= offset < len(source):
                raise ValueError
            page = source[offset:offset+8192].encode()[:min(8192, left)].decode(errors='ignore')
            if not page:
                raise BufferError
            count = len(page.encode())
            left -= count
            pages.append(dict(path=key, offset=offset, text=page, returnedBytes=count, complete=offset+len(page)==len(source)))
        self.repository = left
        return pages
