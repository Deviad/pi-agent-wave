import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { domainToASCII, domainToUnicode } from 'node:url';
import { resolveAgentDir } from './agent-paths.mjs';
import { withPolicyStore } from './web-policy-store.ts';

export type WebMode = 'ask_once' | 'allow_all';
export type WebChange = { kind: 'enable' | 'disable'; confirmed?: boolean } |
  { kind: 'mode'; mode: WebMode; confirmed?: boolean } | { kind: 'add' | 'remove'; host: string };
/** Trusted broker metadata only. Reason is a short local label, never page or model text. */
export interface WebWaiter {
  runId: string;
  attemptId: string;
  requestId: string;
  profile: string;
  reason: string;
}
export interface WebPrompt {
  id: string;
  host: string;
  unicode: string;
  revision: number;
  expiresMs: number;
  waiters: WebWaiter[];
}
export interface WebPolicyStatus {
  scope: 'operator';
  enabled: boolean;
  mode: WebMode;
  revision: number;
  hosts: string[];
  pending: WebPrompt[];
}
export type WebDecision = { decision: 'domain_approval_required'; promptId: string } |
  { decision: 'web_disabled' | 'domain_denied' | 'policy_allows'; promptId?: never };

/** DNS hostname, not a URL. Require lossless IDNA conversion; this does not establish public routing. */
export function canonicalWebHost(input: string): string {
  const invalid = () => new Error('invalid web hostname');
  if (typeof input !== 'string' || input.length > 1024 || /[^\p{L}\p{M}\p{Nd}.\-]/u.test(input)) throw invalid();
  const name = input.replace(/\.$/, '').toLowerCase().normalize('NFC');
  const ascii = domainToASCII(name);
  const labels = ascii.split('.');
  if (ascii.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      /(?:^|\.)(?:\d+|0x[\da-f]*|local|localhost|internal|lan|home|corp|onion|arpa|invalid)$/.test(ascii)) throw invalid();
  const original = name.split('.');
  const decoded = domainToUnicode(ascii);
  const unicode = decoded.split('.');
  if (original.length !== labels.length || /[^\p{L}\p{M}\p{Nd}.\-]/u.test(decoded) || domainToASCII(decoded) !== ascii ||
      labels.some((label, i) => (label.startsWith('xn--') && label === unicode[i]) ||
        (original[i] !== label && original[i] !== unicode[i]))) throw invalid();
  return ascii;
}

/** Use for operator list rendering alongside the exact ASCII key, never for comparisons. */
export function unicodeWebHost(host: string): string {
  return domainToUnicode(canonicalWebHost(host));
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_.:@/ -]{1,256}$/u.test(value)) throw new Error('invalid web policy label');
  return value;
}
function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid policy number');
  return value;
}
function liveOrigin(value: unknown): boolean {
  const pid = number(value);
  if (pid <= 0) throw new Error('invalid web prompt origin');
  try { return process.kill(pid, 0); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

function expireOrphans(db: DatabaseSync) {
  for (const row of db.prepare("SELECT DISTINCT origin_pid FROM domain_prompts WHERE state='pending'").all()) {
    if (!liveOrigin(row.origin_pid)) {
      db.prepare("UPDATE domain_prompts SET state='expired' WHERE state='pending' AND origin_pid=?").run(number(row.origin_pid));
    }
  }
}

function storedHost(value: unknown): string {
  if (typeof value !== 'string' || canonicalWebHost(value) !== value) throw new Error('invalid stored host');
  return value;
}
function policy(db: DatabaseSync) {
  const row = db.prepare('SELECT * FROM web_policy WHERE singleton=1').get();
  if (row?.schema_version !== 1 || (row.enabled !== 0 && row.enabled !== 1) ||
      (row.mode !== 'ask_once' && row.mode !== 'allow_all')) throw new Error('invalid web policy');
  const mode: WebMode = row.mode;
  return { enabled: row.enabled === 1, mode, revision: number(row.revision) };
}
function waiters(db: DatabaseSync, id: string): WebWaiter[] {
  return db.prepare('SELECT * FROM domain_waiters WHERE prompt_id=?').all(id).map(row => ({
    runId: text(row.run_id), attemptId: text(row.attempt_id), requestId: text(row.request_id),
    profile: text(row.profile), reason: text(row.reason),
  }));
}
function status(db: DatabaseSync, now: number): WebPolicyStatus {
  const current = policy(db);
  const hosts = db.prepare('SELECT host FROM approved_hosts ORDER BY host').all().map(row => storedHost(row.host));
  const pending = db.prepare(`SELECT * FROM domain_prompts WHERE state='pending' AND revision=? AND expires_ms>? ORDER BY host`)
    .all(current.revision, now).map(row => {
      const id = text(row.id);
      const host = storedHost(row.host);
      return { id, host, unicode: unicodeWebHost(host), revision: current.revision,
        expiresMs: number(row.expires_ms), waiters: waiters(db, id) };
    });
  return { scope: 'operator', ...current, hosts, pending };
}

/** Read-only snapshot for status/list/pending. Never starts a writer or expires prompts.
 * Supply profile compatibility separately from trusted run state. Errors mean blocked. */
export function readWebPolicy(dir = resolveAgentDir()): WebPolicyStatus {
  return withPolicyStore(dir, 'read', db => status(db, Date.now())) ??
    { scope: 'operator', enabled: false, mode: 'ask_once', revision: 0, hosts: [], pending: [] };
}

/** Construct once at trusted local broker startup, NOT per command, run or status view.
 * Never expose the writer to providers/guests. Only check() belongs on the broker request path.
 * Every exception blocks access; stale revisions require full reevaluation, not blind retry. */
export class WebPolicyWriter {
  private readonly dir: string;
  private readonly clock: () => number;
  private readonly listeners = new Set<(revision: number) => void>();

  constructor(dir = resolveAgentDir(), clock = Date.now) {
    this.dir = dir;
    this.clock = clock;
    withPolicyStore(dir, 'startup', db => {
      policy(db);
      expireOrphans(db);
    });
  }

  /** Post-commit invalidation for this writer only. Reread even if no notification arrived. */
  subscribe(listener: (revision: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private transaction<T>(expected: number, work: (db: DatabaseSync, current: ReturnType<typeof policy>, now: number) => T): T {
    const result = withPolicyStore(this.dir, 'write', db => {
      const current = policy(db);
      if (current.revision !== expected) throw new Error('stale web policy');
      const value = work(db, current, number(this.clock()));
      return { value, revision: policy(db).revision };
    });
    if (!result) throw new Error('missing web policy');
    if (result.revision !== expected) for (const listener of this.listeners) listener(result.revision);
    return result.value;
  }

  /** Operator only. Confirm after showing the global impact of enabling unrestricted public reads. */
  change(expected: number, change: WebChange): WebPolicyStatus {
    return this.transaction(expected, (db, current, now) => {
      switch (change.kind) {
        case 'enable': current.enabled = true; break;
        case 'disable': current.enabled = false; break;
        case 'mode': current.mode = change.mode; break;
        case 'add': approve(db, canonicalWebHost(change.host), expected, now); break;
        case 'remove': db.prepare('DELETE FROM approved_hosts WHERE host=?').run(canonicalWebHost(change.host)); break;
        default: throw new Error('invalid web policy change');
      }
      if ((change.kind === 'enable' || change.kind === 'mode') && current.mode === 'allow_all' && change.confirmed !== true) {
        throw new Error('confirm allow_all');
      }
      advance(db, current, now);
      return status(db, now);
    });
  }

  /** Policy factor only, never a network permit. For unattended requests park using promptId.
   * Recheck active attempt, deadline, purpose, route and budget outside this store on every use. */
  check(input: string, request: WebWaiter, expected: number): WebDecision {
    const host = canonicalWebHost(input);
    return this.transaction<WebDecision>(expected, (db, current, now) => {
      if (!current.enabled) return { decision: 'web_disabled' };
      if (current.mode === 'allow_all' || db.prepare('SELECT 1 FROM approved_hosts WHERE host=?').get(host)) {
        return { decision: 'policy_allows' };
      }
      const run = text(request.runId);
      if (db.prepare('SELECT 1 FROM domain_denials WHERE host=? AND run_id=?').get(host, run)) return { decision: 'domain_denied' };
      db.prepare("UPDATE domain_prompts SET state='expired' WHERE state='pending' AND expires_ms<=?").run(now);
      expireOrphans(db);
      const existing = db.prepare("SELECT id FROM domain_prompts WHERE host=? AND revision=? AND state='pending'").get(host, expected);
      const promptId = existing ? text(existing.id) : randomUUID();
      if (!existing) db.prepare("INSERT INTO domain_prompts VALUES(?,?,?,'pending',?,?)").run(promptId, host, expected, now + 300_000, process.pid);
      db.prepare('INSERT INTO domain_waiters VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING')
        .run(promptId, run, text(request.attemptId), text(request.requestId), text(request.profile), text(request.reason));
      return { decision: 'domain_approval_required', promptId };
    });
  }

  /** Local operator only. Wake returned waiters for reevaluation AFTER return, never auto-dispatch. */
  resolve(expected: number, id: string, answer: 'approve' | 'deny'): WebWaiter[] {
    return this.transaction(expected, (db, current, now) => {
      const row = db.prepare("SELECT host, origin_pid FROM domain_prompts WHERE id=? AND revision=? AND state='pending' AND expires_ms>?")
        .get(text(id), expected, now);
      if (!row || !liveOrigin(row.origin_pid) || !current.enabled || current.mode !== 'ask_once') throw new Error('stale or expired web prompt');
      const host = storedHost(row.host);
      const waiting = waiters(db, id);
      if (!waiting.length) throw new Error('empty web prompt');
      if (answer === 'approve') {
        approve(db, host, expected, now);
        db.prepare("UPDATE domain_prompts SET state='approved' WHERE id=?").run(id);
        advance(db, current, now);
      } else if (answer === 'deny') {
        db.prepare('INSERT OR IGNORE INTO domain_denials SELECT ?,run_id FROM domain_waiters WHERE prompt_id=?').run(host, id);
        db.prepare("UPDATE domain_prompts SET state='denied' WHERE id=?").run(id);
      } else throw new Error('invalid web prompt answer');
      return waiting;
    });
  }

  /** Explicit local retry clears suppression for one run only. Does not grant access. */
  retry(expected: number, host: string, runId: string): void {
    this.transaction(expected, db => {
      db.prepare('DELETE FROM domain_denials WHERE host=? AND run_id=?').run(canonicalWebHost(host), text(runId));
    });
  }
}

function approve(db: DatabaseSync, host: string, revision: number, now: number) {
  db.prepare('INSERT INTO approved_hosts VALUES(?,?,?,?) ON CONFLICT(host) DO NOTHING')
    .run(host, new Date(now).toISOString(), `uid:${process.getuid?.()}`, revision + 1);
}

// Only global policy/list mutations advance the epoch. Queue bookkeeping is CAS-checked
// against it but must not invalidate concurrent joiners or unrelated denials.
function advance(db: DatabaseSync, current: ReturnType<typeof policy>, now: number) {
  db.prepare('UPDATE web_policy SET enabled=?, mode=?, revision=?, changed_utc=? WHERE singleton=1 AND revision=?')
    .run(Number(current.enabled), current.mode, number(current.revision + 1), new Date(now).toISOString(), current.revision);
  db.exec("UPDATE domain_prompts SET state='expired' WHERE state='pending'");
}
