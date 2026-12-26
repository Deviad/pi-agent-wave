import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createWebPolicyCommand } from '../lib/web-policy-command.ts';
import { readWebPolicy, WebPolicyWriter } from '../lib/web-policy.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const messages: string[] = [];
  const prompts: string[] = [];
  let writer: WebPolicyWriter | undefined;
  const command = createWebPolicyCommand(() => dir, path => writer = new WebPolicyWriter(path));
  const ui = {
    notify(text: string) { messages.push(text); },
    async select(title: string, options: string[]): Promise<string | undefined> {
      prompts.push(title);
      return options[0];
    },
  };
  const run = (args: string) => command(args, { mode: 'tui', hasUI: true, ui });
  return { dir, messages, prompts, command, run, ui, policy: () => readWebPolicy(dir), writer: () => {
    assert.ok(writer);
    return writer;
  } };
}

test('gateway rehearsal is TUI-only and independent of persistent policy', async t => {
  const { dir, command, ui, run, messages, prompts } = fixture(t);
  await command('rehearse', { mode: 'rpc', hasUI: true, ui });
  assert.match(messages.at(-1)!, /requires the local interactive terminal/);
  await run('rehearse');
  assert.equal(messages.at(-1), 'Gateway fixture passed; no network or policy changes.');
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(prompts, []);
  await run('rehearse example.org');
  assert.match(messages.at(-1)!, /^\/wave-web status/);
});

test('only interactive local commands open the store; strict grammar, status and exact IDNA list', async t => {
  const { dir, command, ui, run, messages, policy } = fixture(t);
  await command('enable', { mode: 'rpc', hasUI: true, ui });
  await command('enable', { mode: 'tui', hasUI: false, ui });
  assert.deepEqual(readdirSync(dir), []);
  await run('status');
  assert.match(messages.at(-1)!, /disabled.*revision 0.*0 approvals.*profile:.*no/i);
  for (const bad of ['enable now', 'mode allow_all yes', 'add *.org', 'add a.org b.org']) await run(bad);
  assert.equal(policy().revision, 0);
  await run('enable');
  await run('add bücher.example.org');
  await run('list');
  assert.match(messages.at(-1)!, /bücher.example.org.*xn--bcher-kva.example.org/);
  await run('remove xn--bcher-kva.example.org');
  assert.deepEqual(policy().hosts, []);
});

test('allow_all and re-enable require explicit non-default consent; stale confirmation cannot persist', async t => {
  const { run, prompts, ui, writer, messages, policy } = fixture(t);
  await run('enable');
  await run('mode allow_all');
  assert.equal(policy().mode, 'ask_once');
  assert.match(prompts[0]!, /public HTTPS.*all.*projects/i);
  ui.select = async (_, options) => { writer().change(1, { kind: 'disable' }); return options[1]; };
  await run('mode allow_all');
  assert.equal(policy().mode, 'ask_once');
  assert.match(messages.at(-1)!, /stale/i);
  ui.select = async (_, options) => options[1];
  await run('mode allow_all');
  await run('enable');
  await run('add docs.example.org');
  await run('remove docs.example.org');
  assert.match(messages.at(-1)!, /remains reachable/i);
  await run('disable');
  ui.select = async () => undefined;
  await run('enable');
  assert.equal(policy().enabled, false);
  await run('mode ask_once');
  assert.equal(policy().mode, 'ask_once');
});

test('one writer across commands, explicit scoped domain decision, cancellation and simultaneous terminals', async t => {
  const { dir, run, ui, writer, policy } = fixture(t);
  await run('enable');
  const request = { runId: 'run1', attemptId: 'a', requestId: 'q', profile: 'docs', reason: 'lookup' };
  const host = 'docs.example.org';
  writer().check(host, request, 1);
  let title = '';
  let choices: string[] = [];
  ui.select = async (label, options) => { title = label; choices = options; return undefined; };
  await run('pending');
  for (const value of [host, 'run1', 'docs', 'lookup']) assert.ok(title.includes(value));
  assert.deepEqual(choices, ['Deny', 'Approve this domain for all future runs']);
  assert.equal(policy().pending.length, 1);
  ui.select = async () => 'Deny';
  await run('pending');
  assert.equal(writer().check(host, request, 1).decision, 'domain_denied');
  writer().check('new.example.org', request, 1);
  ui.select = async () => 'Approve this domain for all future runs';
  await run('pending');
  assert.deepEqual(policy().hosts, ['new.example.org']);
  writer().check('pending.example.org', request, 2);
  ui.select = async () => undefined;
  await createWebPolicyCommand(() => dir)('pending', { mode: 'tui', hasUI: true, ui });
  assert.equal(policy().pending[0]?.host, 'pending.example.org');
  assert.deepEqual(policy().hosts, ['new.example.org']);
});
