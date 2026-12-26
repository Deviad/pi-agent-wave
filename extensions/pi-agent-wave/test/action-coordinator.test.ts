import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionStore } from '../lib/action-store.ts';
import { ActionCoordinator } from '../lib/action-coordinator.ts';
import type { PlanInput } from '../lib/action-plan.ts';

for (const mode of ['confirm', 'timeout', 'deny', 'stale', 'disable', 'expired', 'reveal', 'shared', 'stall', 'restart']) {
  test(`offline operator flow: ${mode}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'form-'));
    const store = new ActionStore(join(root, 'state.sqlite'));
    t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    let now = 1000, sends = 0, pageId = 'page', enabled = true;
    const bytes = new Uint8Array(new SharedArrayBuffer(1));
    let aborted = false;
    const coordinator = new ActionCoordinator(store, {
      now: () => now, authorized: () => enabled,
      current: (): PlanInput => ({ intentId: 'intent', runId: 'r', operationId: 'o', attemptId: 'a',
        policyRevision: 'rev', sessionId: 's', pageId, deadline: mode === 'stall' ? 1050 : 4000,
        form: { kind: 'public', adapter: 'fixture', version: '1', origin: 'https://forms.example.org',
          route: '/apply', method: 'POST', effect: 'Apply', schema: [{ name: 'title', kind: 'public', maxBytes: 64 }, { name: 'doc', kind: 'file', maxBytes: 8 }] },
        publicFields: [{ name: 'title', values: ['hello'] }], privateFields: [], attachments: [{ name: 'doc', bytes, filename: 'a.txt', ref: 'ref' }] }),
      async sendOnce(plan, signal) {
        if (mode === 'stall') {
          signal.addEventListener('abort', () => { aborted = true; });
          await new Promise(() => {});
        }
        sends++; assert.ok(plan.sealedBytes.includes('hello'));
        if (mode === 'timeout') throw new Error('lost response');
        return 'confirmed';
      },
    });
    const { id, digest, text } = coordinator.prepare();
    assert.match(text, /hello/);
    assert.equal(sends, 0);
    if (mode === 'deny') coordinator.deny(id);
    else coordinator.approve(id, digest, 'Submit once');
    if (mode === 'restart') {
      store.close();
      const reopened = new ActionStore(join(root, 'state.sqlite'));
      try { assert.equal(reopened.status(id), 'expired'); } finally { reopened.close(); }
      return;
    }
    if (mode === 'shared') bytes[0]++;
    if (mode === 'reveal') {
      pageId = 'changed';
      assert.throws(() => coordinator.reveal(id));
      pageId = 'page';
    }
    if (mode === 'stale') pageId = 'different';
    if (mode === 'disable') enabled = false;
    if (mode === 'expired') now = 4000;
    const results = await Promise.allSettled([coordinator.execute(id), coordinator.execute(id)]);
    if (mode === 'expired') assert.equal(store.status(id, now), 'expired');
    if (mode === 'stall') {
      assert.ok(aborted);
      assert.equal(store.status(id), 'unknown');
      await assert.rejects(coordinator.execute(id));
      return;
    }
    const expected = mode === 'confirm' || mode === 'timeout' ? 1 : 0;
    assert.equal(results.filter(r => r.status === 'fulfilled').length, expected);
    await assert.rejects(coordinator.execute(id));
    assert.equal(sends, expected);
    if (expected) assert.equal(store.status(id), mode === 'confirm' ? 'confirmed' : 'unknown');
  });
}
