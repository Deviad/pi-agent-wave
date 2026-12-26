import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { resolveAgentDir } from './agent-paths.mjs';
import { canonicalWebHost, readWebPolicy, unicodeWebHost, WebPolicyWriter,
  type WebChange, type WebPolicyStatus } from './web-policy.ts';

type UI = Pick<ExtensionContext['ui'], 'notify' | 'select'>;
type Context = Pick<ExtensionContext, 'mode' | 'hasUI'> & { ui: UI };
const usage = '/wave-web status | enable | disable | mode ask_once | mode allow_all | list | add HOST | remove HOST | pending | rehearse';
const approve = 'Approve this domain for all future runs';
const open = 'Allow all public HTTPS reads';

function displayHost(host: string) {
  const ascii = canonicalWebHost(host);
  return `${unicodeWebHost(ascii)} (${ascii})`;
}

function summary(policy: WebPolicyStatus) {
  // Phase 3 has no reader profile attachment or network path.
  return `Web ${policy.enabled ? 'enabled' : 'disabled'}; mode ${policy.mode}; revision ${policy.revision}; ` +
    `${policy.hosts.length} approvals; compatible run profile: no. ` +
    'Operator policy persists across all projects and future runs until changed.';
}

function parseChange(args: string): WebChange | undefined {
  const [kind, value, extra] = args.split(/ +/);
  if (extra !== undefined) return;
  if ((kind === 'enable' || kind === 'disable') && !value) return { kind };
  if (kind === 'mode' && (value === 'allow_all' || value === 'ask_once')) return { kind, mode: value };
  if ((kind === 'add' || kind === 'remove') && value) return { kind, host: canonicalWebHost(value) };
}

async function reviewPending(ui: UI, policy: WebPolicyStatus, writer: WebPolicyWriter) {
  if (!policy.pending.length) return ui.notify('No pending domain approvals.');
  for (const prompt of policy.pending) {
    const requests = prompt.waiters.map(({ profile, runId, reason }) =>
      JSON.stringify({ profile, runId, reason }).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu, '?'));
    const choice = await ui.select(`Exact host: ${displayHost(prompt.host)}\n${requests.join('\n')}`,
      ['Deny', approve]);
    if (choice !== approve && choice !== 'Deny') return;
    writer.resolve(policy.revision, prompt.id, choice === approve ? 'approve' : 'deny');
    ui.notify(`${choice === approve ? 'Approved' : 'Denied'}: ${displayHost(prompt.host)}`);
    // Approval advances the revision. Never reuse the remaining snapshot.
    if (choice === approve) return;
  }
}

/** Open lazily; startup expires orphaned prompts, not another terminal's live requests. */
export function createWebPolicyCommand(directory = resolveAgentDir, start = (dir: string) => new WebPolicyWriter(dir)) {
  let writer: WebPolicyWriter | undefined;
  let dir: string | undefined;
  return async (raw: string, { mode, hasUI, ui }: Context): Promise<void> => {
    if (mode !== 'tui' || !hasUI) return ui.notify('/wave-web requires the local interactive terminal.', 'error');
    try {
      const args = raw.trim() || 'status';
      if (args === 'rehearse') {
        const { rehearseGateway } = await import('./gateway-rehearsal.ts');
        await rehearseGateway();
        return ui.notify('Gateway fixture passed; no network or policy changes.');
      }
      dir ??= directory();
      if (args === 'status' || args === 'list') {
        const policy = readWebPolicy(dir);
        return ui.notify(args === 'status' ? summary(policy) :
          [summary(policy), ...policy.hosts.map(displayHost)].join('\n'));
      }
      const change = parseChange(args);
      if (!change && args !== 'pending') return ui.notify(usage, 'error');
      writer ??= start(dir);
      const policy = readWebPolicy(dir);
      if (!change) return await reviewPending(ui, policy, writer);
      if ((change.kind === 'mode' && change.mode === 'allow_all') ||
          (change.kind === 'enable' && policy.mode === 'allow_all')) {
        const choice = await ui.select('Allow public HTTPS reads without domain prompts for all eligible runs across all projects, ' +
          'including future runs until changed? No authenticated access, uploads or submissions.', ['Cancel', open]);
        if (choice !== open) return ui.notify('Web policy unchanged.');
        change.confirmed = true;
      }
      const updated = writer.change(policy.revision, change);
      const host = 'host' in change ? `\n${change.kind}: ${displayHost(change.host)}` : '';
      const warning = change.kind === 'remove' && updated.mode === 'allow_all' && updated.enabled
        ? ' This host remains reachable until you switch to ask_once or disable web.' : '';
      ui.notify(summary(updated) + host + warning);
    } catch (error) {
      ui.notify(error instanceof Error && /stale|expired/.test(error.message)
        ? 'Web decision stale or expired. Review current policy and requests again.'
        : `Web policy blocked. Check the host and private policy store. ${usage}`, 'error');
    }
  };
}
