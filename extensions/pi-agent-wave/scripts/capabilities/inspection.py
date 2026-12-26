"""One serialized debit and replay boundary for local v2 inspection."""
import json
import threading
import time


class Inspection:
    def __init__(self, source, check, deadline, inputs=None, outputs=None, *, workspace=None, retain=None):
        self.workspace = workspace
        self.retain = retain
        self.source = source
        self.check = check
        self.deadline = deadline
        self.inputs = inputs
        self.outputs = outputs
        self.repository = 128 * 1024
        self.checks = 5 if check else 0  # sixth slot reserved for verification
        self.requests = {}
        self.lock = threading.Lock()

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

    def invoke(self, method, args):
        with self.lock:
            request = args['id']
            envelope = dict(version=2, id=request)

            def blocked(code, step):
                return dict(envelope, kind='blocked', code=code, nextStep=step)

            if time.monotonic() >= self.deadline:
                return blocked('expired', 'Stop inspection.')
            cached = self.requests.get(request)
            if cached:
                if cached[:2] != (method, args):
                    return blocked('request_conflict', 'Use a fresh ID.')
                if cached[2]['kind'] in ('ok', 'partial') and method in ('readInput', 'readOutput'):
                    reader = self.inputs if method == 'readInput' else self.outputs
                    current = reader.invoke(args)
                    if current['kind'] != 'ok':
                        return current
                return cached[2]
            if len(self.requests) >= 512:
                return blocked('budget_exhausted', 'Request storage full. Finish with existing evidence.')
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
                try:
                    pages = self._pages(args['reads'])
                    result = dict(envelope, kind='ok', data=pages)
                except ValueError:
                    result = blocked('invalid_range', 'Use inventory keys and valid character offsets.')
                except BufferError:
                    result = blocked('budget_exhausted', 'Repository bytes insufficient. Use existing slices or a smaller batch.')
            else:
                raise ValueError('unsupported inspection method')
            result['remaining'] = dict(result.get('remaining', {}), repositoryBytes=self.repository,
                                       checks=self.checks, milliseconds=max(0, int((self.deadline-time.monotonic())*1000)))
            if self.inputs:
                result['remaining']['readBytes'] = self.inputs.remaining_bytes
            self.requests[request] = (method, args, result)
            return result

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
