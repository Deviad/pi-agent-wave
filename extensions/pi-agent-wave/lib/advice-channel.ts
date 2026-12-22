import type { MessengerSession, SupervisorMessage } from './supervisor-messages.ts';

export type AdviceRequest = {
	key: string;
	/** Atomically claim and rebuild on every send, including the single drop retry. */
	prepare(): SupervisorMessage | null;
	start(): boolean;
	finish(event: 'answered' | 'unavailable' | 'release', reason?: 'interrupted' | 'mixed' | 'provider' | 'tools' | 'empty' | 'dropped'): void;
};

type Pending = { request: AdviceRequest; drops: number; held?: boolean };
type Submission = { pending: Pending; message: SupervisorMessage; started: boolean };

/** Serial, idle-only channel. A queued request holds neither a database lock nor a Pi turn. */
export class AdviceChannel {
	private queue = new Map<string, Pending>();
	private current?: Submission;
	private timer?: ReturnType<typeof setTimeout>;
	private guard = false;
	private busy = false;
	private readonly session: () => MessengerSession | null;
	private readonly ack: number;
	private readonly delay: number;

	constructor(session: () => MessengerSession | null, ack: number, delay: number) {
		this.session = session;
		this.ack = ack;
		this.delay = delay;
	}

	enqueue(request: AdviceRequest): void {
		if (!this.queue.has(request.key)) this.queue.set(request.key, { request, drops: 0 });
		this.pump();
	}

	pump(): void {
		const session = this.session();
		if (this.current || this.timer || this.guard || this.busy || !session?.isIdle()) return;
		for (const [key, pending] of this.queue) {
			if (pending.held) continue;
			const message = pending.request.prepare();
			if (!message) { this.queue.delete(key); continue; }
			const entry = { pending, message, started: false };
			this.current = entry;
			this.timer = setTimeout(() => this.drop(entry), this.ack);
			this.timer.unref?.();
			try { session.send(message); } catch { this.drop(entry); }
			return;
		}
	}

	private drop(entry: Submission): void {
		if (this.current !== entry || entry.started) return;
		clearTimeout(this.timer);
		this.current = undefined;
		entry.pending.request.finish('release');
		if (++entry.pending.drops >= 2) {
			entry.pending.held = true;
			this.timer = undefined;
			this.session()?.notify('Wave summary pending until your next prompt.');
			this.pump();
		} else {
			this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, this.delay);
			this.timer.unref?.();
		}
	}

	matches(key: string): boolean { return this.current?.message.details.deliveryKey === key; }
	blocksTools(): boolean { return this.guard; }

	start(key: string): void {
		const entry = this.current;
		// Even a late or stale custom message can initiate a Pi turn. Isolate it until settled.
		this.busy = this.guard = true;
		if (!entry || !this.matches(key) || entry.started) return;
		clearTimeout(this.timer);
		this.timer = undefined;
		entry.started = true;
		if (!entry.pending.request.start()) this.interrupt(true);
	}

	otherPrompt(user: boolean): void {
		if (user) for (const item of this.queue.values()) {
			if (item.held) { item.drops = 0; item.held = false; }
		}
		if (this.current?.started) this.interrupt();
		this.guard = false;
	}

	interrupt(isolate = false): void {
		const entry = this.current;
		if (entry) {
			clearTimeout(this.timer);
			this.timer = undefined;
			this.current = undefined;
			this.queue.delete(entry.pending.request.key);
			entry.pending.request.finish('unavailable', 'mixed');
		}
		this.guard = isolate;
	}

	answer(message: { stopReason?: string; content?: unknown }): boolean {
		const entry = this.current;
		if (!entry?.started) return this.guard;
		const blocks: unknown[] = Array.isArray(message.content) ? message.content : [];
		const tools = blocks.some(b => b && typeof b === 'object' && 'type' in b && b.type === 'toolCall');
		const text = blocks.some(b => b && typeof b === 'object' && 'type' in b && b.type === 'text' && 'text' in b && typeof b.text === 'string' && b.text.trim());
		this.queue.delete(entry.pending.request.key);
		this.current = undefined;
		// Tool batches and Pi's own provider recovery can run after message_end. Only a fresh
		// prompt or agent_settled ends isolation; neither can confirm this answer later.
		const calledTools = tools || message.stopReason === 'toolUse';
		if (!calledTools && message.stopReason === 'stop' && text) entry.pending.request.finish('answered');
		else entry.pending.request.finish('unavailable', calledTools ? 'tools' : message.stopReason === 'stop' ? 'empty' : 'provider');
		return true;
	}

	settled(): void {
		if (this.current?.started) this.interrupt();
		this.guard = this.busy = false;
		this.pump();
	}

	reset(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		const entry = this.current;
		this.current = undefined;
		this.queue.clear();
		this.guard = this.busy = false;
		if (entry) entry.pending.request.finish(entry.started ? 'unavailable' : 'release', 'interrupted');
	}
}
