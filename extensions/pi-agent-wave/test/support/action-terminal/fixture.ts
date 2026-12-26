// Test-only local UI. No production command, provider, upload or HTTP transport.
import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ActionCoordinator } from '../../../lib/action-coordinator.ts';
import type { PlanInput } from '../../../lib/action-plan.ts';
import { ActionStore } from '../../../lib/action-store.ts';

export default function fixture(pi: ExtensionAPI) {
  if (!process.env.CASES || process.env.PI_OFFLINE !== '1' || process.env.HOME !== process.cwd()) return;
  pi.on('session_start', async (_, ctx) => ctx.ui.setStatus('fixture', 'Fixture ready'));
  pi.registerCommand('approval-fixture', {
    description: 'Exercise offline form approval',
    async handler(_, ctx) {
      const modes: string[] = JSON.parse(process.env.CASES ?? '[]');
      const store = new ActionStore(`${process.cwd()}/actions.sqlite`);
      try {
        for (const mode of modes) {
          let changed = '';
          let sends = 0;
          const deadline = Date.parse('2026-01-01T00:05:00Z');
          const now = () => changed === 'expiry' ? deadline : deadline - 300000;
          const coordinator = new ActionCoordinator(store, {
            now, authorized: () => true,
            current: (): PlanInput => ({
              intentId: `application-${mode}`, runId: 'run', operationId: 'op', attemptId: 'attempt', deadline,
              policyRevision: changed === 'policy' ? 'v2' : 'v1', sessionId: changed === 'session' ? 'new' : 'session',
              pageId: changed === 'page' ? 'new' : 'page',
              form: { kind: 'public', adapter: 'fixture', version: '1', method: 'POST', effect: 'File application',
                origin: changed === 'recipient' ? 'https://other.example.org' : 'https://forms.example.org',
                route: changed === 'route' ? '/other' : '/apply', schema: [
                  { name: 'title', kind: 'public', maxBytes: 64 }, { name: 'email', kind: 'private', maxBytes: 64 },
                  { name: 'note', kind: 'public', optional: true, maxBytes: 64 }, { name: 'doc', kind: 'file', maxBytes: 8 },
                ] },
              publicFields: [{ name: 'title', values: [changed === 'field' ? 'Manager' : 'Engineer'] }],
              privateFields: [{ name: 'email', ref: 'local-email', values: ['private@example.org'] }],
              attachments: [{ name: 'doc', ref: 'local-cv', filename: 'cv.txt',
                bytes: new TextEncoder().encode(changed === 'attachment' ? 'abd' : 'abc') }],
            }),
            async sendOnce() { sends++; throw new Error('unexpected send'); },
          });
          const { id, digest, text } = coordinator.prepare();
          const prepared = store.status(id, now());
          const selection = await ctx.ui.select(`Fixture ${mode}\n${text}`, ['Deny', 'Submit once']);
          const choice = selection === 'Deny' ? 'deny' : selection ?? 'cancel';
          let approved = false;
          let error = null;
          if (choice !== 'Submit once') coordinator.deny(id);
          else {
            const stale = mode.startsWith('stale-');
            if (stale) changed = mode.slice('stale-'.length);
            try {
              coordinator.approve(id, digest, choice);
              approved = store.status(id, now()) === 'approved';
              if (!stale && mode !== 'approve') {
                changed = mode;
                await coordinator.execute(id);
              }
            } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
          }
          const status = store.status(id, now());
          appendFileSync('results', JSON.stringify({ mode, id, digest, prepared, choice, approved, status, sends, error }) + '\n');
          if (status === 'approved') coordinator.deny(id);
          await ctx.ui.select(`Recorded ${mode}: ${status}`, ['Continue']);
        }
      } finally { store.close(); }
      ctx.ui.setStatus('fixture', 'Fixture complete');
    },
  });
}
