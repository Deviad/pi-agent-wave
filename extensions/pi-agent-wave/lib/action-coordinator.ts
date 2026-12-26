import { isDeepStrictEqual } from 'node:util';
import { preparePlan, previewPlan, validatePlan, type ActionPlan, type PlanInput } from './action-plan.ts';
import type { ActionOutcome, ActionStore } from './action-store.ts';

// Host-only, one registered adapter per coordinator. The adapter checks the pinned
// TLS destination and interprets a business signal, never just an HTTP status.
type Adapter = {
  now(): number;
  authorized(): boolean;
  current(): PlanInput;
  sendOnce(plan: ActionPlan, signal: AbortSignal): Promise<'confirmed' | 'rejected_by_recipient' | 'unknown'>;
};

type Pending = { plan: ActionPlan; snapshot: PlanInput; timer: NodeJS.Timeout };

export class ActionCoordinator {
  readonly #store: ActionStore;
  readonly #adapter: Adapter;
  #pending?: Pending;

  constructor(store: ActionStore, adapter: Adapter) {
    this.#store = store;
    this.#adapter = adapter;
  }

  #snapshot() {
    const input = structuredClone(this.#adapter.current());
    // structuredClone alone retains shared backing stores.
    return { ...input, attachments: input.attachments.map(file => ({ ...file, bytes: file.bytes.slice() })) };
  }

  prepare(expected?: Pick<PlanInput['form'], 'adapter' | 'version' | 'origin' | 'route'>) {
    if (this.#pending || this.#adapter.authorized() !== true) throw new Error('unsupported_action');
    const snapshot = this.#snapshot();
    const { adapter, version, origin, route } = snapshot.form;
    if (expected && !isDeepStrictEqual(expected, { adapter, version, origin, route })) throw new Error('tool_denied');
    const now = this.#adapter.now();
    const plan = preparePlan(snapshot, now);
    const text = previewPlan(plan, now);
    this.#store.prepare(plan, now);
    const timer = setTimeout(() => {
      this.#pending = undefined;
      this.#store.expire(plan.id, plan.expires);
    }, plan.expires - now).unref();
    this.#pending = { plan, snapshot, timer };
    return { id: plan.id, digest: plan.digest, text };
  }

  #get(id: string) {
    if (this.#pending?.plan.id !== id || !this.#pending) throw new Error('unsupported_action');
    return this.#pending;
  }

  #validate({ plan, snapshot }: Pending) {
    if (!isDeepStrictEqual(snapshot, this.#snapshot()) || this.#adapter.authorized() !== true)
      throw new Error('policy_changed');
    validatePlan(plan, this.#adapter.now());
  }

  reveal(id: string) {
    const pending = this.#get(id);
    try {
      this.#validate(pending);
      return previewPlan(pending.plan, this.#adapter.now(), { reveal: true });
    } catch (error) { this.deny(id); throw error; }
  }

  approve(id: string, digest: string, decision: 'Submit once') {
    const pending = this.#get(id);
    if (decision !== 'Submit once' || digest !== pending.plan.digest) throw new Error('unsupported_action');
    try { this.#validate(pending); }
    catch (error) { this.deny(id); throw error; }
    this.#store.approve(id, digest, this.#adapter.now());
  }

  deny(id: string) {
    const { plan, timer } = this.#get(id);
    clearTimeout(timer);
    this.#pending = undefined;
    const now = this.#adapter.now();
    if (now >= plan.expires) this.#store.expire(id, now);
    else this.#store.deny(id);
  }

  async execute(id: string) {
    const pending = this.#get(id);
    const { plan } = pending;
    try { this.#validate(pending); }
    catch (error) { this.deny(id); throw error; }
    this.#store.claim(id, plan.digest, this.#adapter.now());
    clearTimeout(pending.timer);
    this.#pending = undefined;
    let outcome: ActionOutcome = 'not_sent';
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      this.#validate(pending);
      const remaining = plan.expires - this.#adapter.now();
      if (remaining <= 0) throw new Error('approval_expired');
      const timeout = new Promise<'unknown'>(resolve => {
        timer = setTimeout(() => { resolve('unknown'); controller.abort(); }, remaining);
      });
      outcome = 'unknown';
      const result = await Promise.race([this.#adapter.sendOnce(plan, controller.signal), timeout]);
      if (result === 'confirmed' || result === 'rejected_by_recipient') outcome = result;
    } catch { /* No adapter diagnostic may escape into a receipt. */ }
    finally { clearTimeout(timer); }
    this.#store.finish(id, outcome);
    return { id, outcome };
  }
}
