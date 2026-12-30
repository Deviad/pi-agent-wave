import { AdviceChannel, type AdviceRequest } from './advice-channel.ts';
import { randomUUID } from "node:crypto";
import type { MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

/**
 * Wave's messages to its supervising model. Each one is a Pi custom message: the model receives it as
 * user-role content with exactly the text Wave wrote, but Pi never puts it in the `Follow-up:` list, the
 * text Escape returns to the editor, or the editor's Up-arrow history. Showing a message grants nothing:
 * a retained answer stays evidence for the supervisor to judge.
 */
export const SUPERVISOR_MESSAGE_TYPE = "delegate-graph";

/** How long a message submitted to an idle session may wait for its `message_start` before it counts as not taken. */
export const SUPERVISOR_ACK_TIMEOUT_MS = 5000;
/** The pause before a dropped message is submitted again, once. */
export const SUPERVISOR_DROP_RETRY_MS = 5000;

export type SupervisorMessageKind = "parked-summary" | "worker-result" | "worker-result-failed" | "supervisor-contract" | "resource-preparation" | "resume";

/** Identifiers and safe display metadata: never a credential or host path. */
export interface SupervisorMessageDetails {
	readonly kind: SupervisorMessageKind;
	/** Matches a `message_start` to its submission; a wake-up's attempt key, otherwise a fresh id. */
	readonly deliveryKey: string;
	readonly runId?: string;
	readonly graph?: string;
	readonly operationId?: string;
	readonly node?: string;
	readonly attemptKey?: string;
	readonly candidateId?: string | null;
	readonly candidateKind?: string | null;
	readonly answerBytes?: number;
	/** Retained failure presentation only; Pi converts message.content into the model prompt. */
	readonly displayContent?: string;
	readonly displaySummary?: string;
	readonly sourceHistory?: 'preflight.syntax';
}

export interface SupervisorMessage {
	readonly content: string;
	readonly details: SupervisorMessageDetails;
}

/** A command-triggered message gets a key that lives only as long as this session. */
export function commandDetails(kind: Exclude<SupervisorMessageKind, "worker-result" | "worker-result-failed" | "parked-summary">, fields: { runId?: string; graph?: string; operationId?: string } = {}): SupervisorMessageDetails {
	return { kind, deliveryKey: `${kind}-${randomUUID()}`, ...fields };
}

/** Terminal control sequences and control characters are removed; line breaks and tabs stay. */
export function sanitizeForDisplay(text: string): string {
	return stripTerminalSequences(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

const LABELS: Record<SupervisorMessageKind, string> = {
	"parked-summary": "parked summary · advisory only",
	"worker-result": "worker result captured",
	"worker-result-failed": "worker result not captured",
	"supervisor-contract": "supervisor contract",
	"resource-preparation": "resource preparation",
	resume: "resume",
};

function shortRun(runId: string | undefined): string {
	if (!runId) return "no run yet";
	return `run ${runId.replace(/^run_/, "").slice(0, 8)}`;
}

function failureReason(content: string, retained: boolean): string {
	const line = content.split("\n").find((entry) => entry.startsWith("reason: "));
	const reason = line ? line.slice("reason: ".length) : "";
	if (retained) return reason.split('; private evidence:')[0].slice(0, 160);
	return reason.length > 80 ? `${reason.slice(0, 79)}…` : reason;
}

function retainedFailure(content: string, details: SupervisorMessageDetails): boolean {
	return details.kind === 'worker-result-failed' && details.deliveryKey === details.attemptKey && content.startsWith('[delegate-graph] worker failure retained:');
}

/** The one-line summary a collapsed message shows. */
export function summaryLine(content: string, details: SupervisorMessageDetails, expanded = false): string {
	const retained = retainedFailure(content, details);
	const label = retained ? 'worker failure retained' : LABELS[details.kind];
	const parts = [`[delegate-graph] ${label}`, shortRun(details.runId)];
	if (details.kind === "parked-summary") {
		parts.push(details.operationId ?? "unknown", details.candidateId ?? "failed");
	} else if (details.kind === "worker-result") {
		parts.push(details.node ?? "unknown", details.candidateKind ?? "none");
		if (typeof details.answerBytes === "number") parts.push(`${details.answerBytes} bytes`);
		if (details.sourceHistory === 'preflight.syntax') parts.push('Earlier Python syntax rejection corrected');
	} else if (details.kind === "worker-result-failed") {
		parts.push(details.node ?? "unknown");
		const reason = failureReason(retained ? details.displayContent ?? content : content, retained);
		if (retained && !expanded && reason) parts.unshift(reason);
		else if (!retained && reason) parts.push(reason);
	} else if (details.graph) {
		parts.push(details.graph);
	}
	return sanitizeForDisplay(parts.join(" · ")).replace(/\s+/g, " ");
}

function isKind(value: unknown): value is SupervisorMessageKind {
	return typeof value === "string" && Object.prototype.hasOwnProperty.call(LABELS, value);
}

/** Reads details written by this module; anything else is not a Wave message. */
export function supervisorDetails(value: unknown): SupervisorMessageDetails | null {
	if (typeof value !== "object" || value === null) return null;
	const kind: unknown = Reflect.get(value, "kind");
	const deliveryKey: unknown = Reflect.get(value, "deliveryKey");
	if (!isKind(kind) || typeof deliveryKey !== "string") return null;
	const text = (key: string): string | undefined => { const field: unknown = Reflect.get(value, key); return typeof field === "string" ? field : undefined; };
	if (kind === 'parked-summary' && (!deliveryKey || !text('attemptKey') || !text('operationId') || !text('runId'))) return null;
	const bytes: unknown = Reflect.get(value, "answerBytes");
	return {
		kind, deliveryKey, runId: text("runId"), graph: text("graph"), operationId: text("operationId"), node: text("node"),
		attemptKey: text("attemptKey"), candidateId: text("candidateId") ?? null, candidateKind: text("candidateKind") ?? null,
		answerBytes: typeof bytes === "number" ? bytes : undefined,
		displayContent: text('displayContent'), displaySummary: text('displaySummary'),
		...(text('sourceHistory') === 'preflight.syntax' ? { sourceHistory: 'preflight.syntax' } : {}),
	};
}

function contentText(content: string | readonly { type: string; text?: string }[]): string {
	if (typeof content === "string") return content;
	return content.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n");
}

/** At most two lines collapsed (summary and expand hint); the full, sanitized text expanded. */
export class SupervisorMessageComponent implements Component {
	private readonly summary: string;
	private readonly body: string;
	private readonly retainedReason?: string;
	private readonly expanded: boolean;
	private readonly hint: string;
	private readonly theme: Pick<Theme, "fg">;

	constructor(content: string, details: SupervisorMessageDetails, options: Pick<MessageRenderOptions, "expanded" | "keyHint">, theme: Pick<Theme, "fg">) {
		const retained = retainedFailure(content, details);
		const display = retained || details.kind === 'parked-summary';
		const compact = display && !options.expanded && details.displaySummary;
		this.summary = compact ? sanitizeForDisplay(compact).replace(/\s+/g, ' ') : summaryLine(content, details, options.expanded);
		this.body = sanitizeForDisplay(display ? details.displayContent ?? content : content);
		if (!options.expanded && retained && !compact) this.retainedReason = sanitizeForDisplay(failureReason(this.body, true));
		this.expanded = options.expanded;
		this.hint = options.keyHint("app.tools.expand", options.expanded ? "to collapse" : "to expand");
		this.theme = theme;
	}

	render(width: number): readonly string[] {
		const columns = Math.max(1, width);
		const lines = [truncateToWidth(this.theme.fg("customMessageLabel", this.summary), columns)];
		// Use spare space on the hint row before clipping a retained diagnosis.
		if (this.retainedReason) {
			const wrapped = wrapTextWithAnsi(this.retainedReason, columns);
			if (wrapped.length === 2) {
				const tail = `${wrapped[1]} · ${this.hint}`;
				if (truncateToWidth(tail, columns) === tail) return [this.theme.fg('customMessageLabel', wrapped[0]), tail];
			}
		}
		if (!this.expanded) return [...lines, truncateToWidth(this.hint, columns)];
		for (const line of this.body.split("\n")) lines.push(...(line ? wrapTextWithAnsi(line.replace(/\t/g, "   "), columns) : [""]));
		lines.push(truncateToWidth(this.hint, columns));
		return lines;
	}

	invalidate(): void {}
}

/** The renderer registered for `delegate-graph`; a message whose details are not Wave's falls back to Pi's default. */
export function renderSupervisorMessage(message: { content: string | readonly { type: string; text?: string }[]; details?: unknown }, options: Pick<MessageRenderOptions, "expanded" | "keyHint">, theme: Pick<Theme, "fg">): Component | undefined {
	const details = supervisorDetails(message.details);
	if (!details) return undefined;
	return new SupervisorMessageComponent(contentText(message.content), details, options, theme);
}

/** What submitting a message produced, as far as the session has said so far. */
export type SubmissionResult =
	/** The session started it; the model turn that answers it is still to come. */
	| "started"
	/** Queued behind a running turn; it resolves at its `message_start` or when that run settles without it. */
	| "queued"
	/** An idle session did not start it in time: not delivered, and the caller may submit again later. */
	| "not-acknowledged"
	/** Pi is compacting: nothing was submitted and nothing was spent. */
	| "compaction-hold"
	/** Dropped twice: waiting for the next run an operator prompt starts. */
	| "held"
	/** Already being delivered; nothing new was submitted. */
	| "in-flight";

type EntryState = "awaiting-start" | "queued" | "started" | "provider-error" | "retry-scheduled" | "held";

interface Entry {
	readonly message: SupervisorMessage;
	state: EntryState;
	drops: number;
	/** Called once, when an assistant message without a provider error follows the message's start. */
	readonly confirm: () => void;
	timer?: ReturnType<typeof setTimeout>;
	ackWaiter?: (result: SubmissionResult) => void;
	dueAt?: number;
}

export interface MessengerSession {
	/** Hands Pi one custom message; returns nothing either way, like `pi.sendMessage`. */
	send(message: SupervisorMessage): void;
	/** `ctx.isIdle()`: false while a turn runs and, on Pi 1.8.0, while compacting. */
	isIdle(): boolean;
	notify(text: string): void;
}

export interface MessengerOptions {
	readonly ackTimeoutMs?: number;
	readonly dropRetryMs?: number;
	readonly now?: () => number;
}

/**
 * Tracks every message Wave has handed the session until the session has really used it. The registry is
 * resolved by session events, so nothing waits on a turn: `message_start` with a message's delivery key
 * starts it, the next assistant message without `stopReason: "error"` confirms it, and a run that settles
 * without starting a queued message has dropped it (Escape clears Pi's queue). The first drop is submitted
 * again after a pause; the second is held until an operator prompt starts a run. While Pi compacts nothing
 * is submitted. State lives in memory and ends with the session; a wake-up's durable pending record is
 * the store's.
 */
export class SupervisorMessenger {
	private readonly entries = new Map<string, Entry>();
	/** Confirmations for messages this session gave up waiting on, so a late start still counts. */
	private readonly lapsed = new Map<string, Entry>();
	private currentPredicate: (details: SupervisorMessageDetails) => boolean = () => true;
	private session: MessengerSession | null = null;
	private compacting = false;
	private readonly ackTimeoutMs: number;
	private readonly dropRetryMs: number;
	private readonly now: () => number;
	readonly advice: AdviceChannel;

	submitAdvice(request: AdviceRequest): void { this.advice.enqueue(request); }
	blocksTools(): boolean { return this.advice.blocksTools(); }

	/** Pi passes the history, not just the queued messages. Only the current, isolated claim may supply advice. */
	filterContext<M extends { role: string; customType?: string; details?: unknown }>(messages: M[], current: (details: SupervisorMessageDetails) => boolean): M[] {
		let lastAnswer = messages.length - 1;
		while (lastAnswer >= 0 && messages[lastAnswer]?.role !== 'assistant') lastAnswer--;
		let advisory: M | undefined;
		let mixed = false;
		const keep = messages.filter((message, index) => {
			const wave = message.role === 'custom' && message.customType === SUPERVISOR_MESSAGE_TYPE;
			const details = wave ? supervisorDetails(message.details) : null;
			if (details?.kind === 'parked-summary') {
				if (index > lastAnswer && this.advice.matches(details.deliveryKey)) {
					if (!current(details) || advisory) { this.advice.interrupt(true); advisory = undefined; }
					else advisory = message;
				}
				return false;
			}
			if (details && !current(details)) {
				const entry = this.entries.get(details.deliveryKey) ?? this.lapsed.get(details.deliveryKey);
				if (entry) this.discard(details.deliveryKey, entry);
				else if (this.lapsed.has(details.deliveryKey)) this.lapsed.delete(details.deliveryKey);
				return false;
			}
			if (index > lastAnswer && (message.role === 'user' || message.role === 'custom')) mixed = true;
			return true;
		});
		if (!this.blocksTools()) return keep;
		if (mixed) { this.advice.interrupt(); return keep; }
		const system = keep.filter(message => message.role === 'system');
		return advisory ? [...system, advisory] : system;
	}

	constructor(options: MessengerOptions = {}) {
		this.ackTimeoutMs = options.ackTimeoutMs ?? SUPERVISOR_ACK_TIMEOUT_MS;
		this.dropRetryMs = options.dropRetryMs ?? SUPERVISOR_DROP_RETRY_MS;
		this.now = options.now ?? Date.now;
		this.advice = new AdviceChannel(() => this.compacting ? null : this.session, this.ackTimeoutMs, this.dropRetryMs);
	}

	/** The session messages go to; a new session forgets every entry of the previous one. */
	attach(session: MessengerSession): void {
		if (this.session !== session) this.reset();
		this.session = session;
	}

	reset(): void {
		this.advice.reset();
		for (const entry of [...this.entries.values(), ...this.lapsed.values()]) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.ackWaiter?.("not-acknowledged");
		}
		this.entries.clear();
		this.lapsed.clear();
		this.compacting = false;
		this.session = null;
	}

	/** Supplies the store-backed currency check used before any entry is (re)sent. Survives reset(). */
	setCurrentPredicate(predicate: (details: SupervisorMessageDetails) => boolean): void {
		this.currentPredicate = predicate;
	}

	/** Drops matching entries from both entries and lapsed without confirming them to the store. */
	cancelWhere(predicate: (message: SupervisorMessage) => boolean): number {
		let cancelled = 0;
		for (const [key, entry] of [...this.entries]) {
			if (!predicate(entry.message)) continue;
			if (this.discard(key, entry)) cancelled++;
		}
		for (const [key, entry] of [...this.lapsed]) {
			if (!predicate(entry.message)) continue;
			if (this.discard(key, entry)) cancelled++;
		}
		return cancelled;
	}

	/** Removes an entry from both maps, stops its timer, and releases any submit waiter as not-acknowledged. */
	private discard(key: string, entry: Entry): boolean {
		let removed = false;
		if (this.entries.get(key) === entry) { this.entries.delete(key); removed = true; }
		if (this.lapsed.get(key) === entry) { this.lapsed.delete(key); removed = true; }
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = undefined;
		const waiter = entry.ackWaiter;
		entry.ackWaiter = undefined;
		waiter?.("not-acknowledged");
		return removed;
	}

	private isCurrentMessage(entry: Entry): boolean {
		try { return this.currentPredicate(entry.message.details); } catch { return false; }
	}

	/** True while Pi is compacting. Observing an idle session ends the hold, so a missed end event cannot keep it. */
	compactionHold(): boolean {
		if (this.compacting && this.session?.isIdle()) this.endCompaction();
		return this.compacting;
	}

	/** Whether a message with this key is still being delivered, and in which state. */
	state(deliveryKey: string): EntryState | null {
		return this.entries.get(deliveryKey)?.state ?? null;
	}

	/**
	 * Submits a message. An idle session must start it within the acknowledgement timeout; a busy one queues
	 * it behind the running turn. `confirm` runs once, when the model has answered it without a provider error.
	 */
	submit(message: SupervisorMessage, confirm: () => void = () => {}): Promise<SubmissionResult> {
		const key = message.details.deliveryKey;
		const existing = this.entries.get(key);
		if (existing) return Promise.resolve(existing.state === "held" ? "held" : "in-flight");
		if (this.compactionHold()) return Promise.resolve("compaction-hold");
		const entry: Entry = { message, state: "awaiting-start", drops: this.lapsed.get(key)?.drops ?? 0, confirm };
		this.lapsed.delete(key);
		this.entries.set(key, entry);
		return this.dispatch(entry);
	}

	private dispatch(entry: Entry): Promise<SubmissionResult> {
		const session = this.session;
		const key = entry.message.details.deliveryKey;
		if (!this.isCurrentMessage(entry)) {
			this.discard(key, entry);
			return Promise.resolve("not-acknowledged");
		}
		if (!session) {
			this.entries.delete(key);
			return Promise.resolve("not-acknowledged");
		}
		const retry = entry.state === "retry-scheduled";
		const idle = session.isIdle();
		const pending = idle ? "awaiting-start" : "queued";
		entry.state = pending;
		const unacknowledged = (keep: boolean) => {
			if (this.entries.get(key) !== entry || entry.state !== pending) return;
			this.entries.delete(key);
			if (keep) this.lapsed.set(key, entry);
			entry.ackWaiter?.("not-acknowledged");
		};
		if (!idle) {
			try { session.send(entry.message); } catch { unacknowledged(retry); return Promise.resolve("not-acknowledged"); }
			return Promise.resolve("queued");
		}
		return new Promise<SubmissionResult>((resolve) => {
			entry.ackWaiter = (result) => { entry.ackWaiter = undefined; if (entry.timer) clearTimeout(entry.timer); entry.timer = undefined; resolve(result); };
			entry.timer = setTimeout(() => unacknowledged(true), this.ackTimeoutMs);
			entry.timer.unref?.();
			try { session.send(entry.message); } catch { unacknowledged(retry); }
		});
	}

	/** `message_start`: a Wave message the session started, or a user prompt that releases held messages. */
	messageStart(message: { role: string; customType?: string; details?: unknown }): void {
		if (message.role === "user") { this.advice.otherPrompt(true); this.release(); return; }
		if (message.role !== "custom") return;
		const details = message.customType === SUPERVISOR_MESSAGE_TYPE ? supervisorDetails(message.details) : null;
		if (details?.kind === 'parked-summary') { this.advice.start(details.deliveryKey); return; }
		this.advice.otherPrompt(false);
		if (!details) return;
		const key = details.deliveryKey;
		const entry = this.entries.get(key) ?? this.lapsed.get(key);
		if (!entry) return;
		if (!this.isCurrentMessage(entry)) { this.discard(key, entry); return; }
		// A late start may acknowledge a copy this session stopped waiting for.
		if (this.lapsed.delete(key)) this.entries.set(key, entry);
		if (entry.state === "started" || entry.state === "provider-error") return;
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = undefined;
		entry.state = "started";
		entry.ackWaiter?.("started");
	}

	/** `message_end`: an assistant message confirms every started message, unless the provider failed. */
	messageEnd(message: { role: string; stopReason?: string; content?: unknown }): void {
		if (message.role !== "assistant" || this.advice.answer(message)) return;
		for (const [key, entry] of [...this.entries]) {
			if (entry.state !== "started" && entry.state !== "provider-error") continue;
			if (this.entries.get(key) !== entry) continue;
			if (!this.isCurrentMessage(entry)) { this.discard(key, entry); continue; }
			if (message.stopReason === "error") {
				if (entry.state === "started") {
					entry.state = "provider-error";
					this.session?.notify(`${summaryLine(entry.message.content, entry.message.details)}: waiting, because the model call failed; it is recorded delivered after the next successful turn`);
				}
				continue;
			}
			this.entries.delete(key);
			try { entry.confirm(); } catch { /* a confirmation failure leaves the store pending, which replays it */ }
		}
	}

	/** `agent_settled`: a queued message the run never started was dropped. */
	agentSettled(): void {
		this.advice.settled();
		for (const [key, entry] of [...this.entries]) {
			if (entry.state !== "queued") continue;
			entry.drops += 1;
			if (entry.drops >= 2) {
				entry.state = "held";
				this.session?.notify(`${summaryLine(entry.message.content, entry.message.details)}: waiting for you; it is sent with your next prompt`);
				continue;
			}
			entry.state = "retry-scheduled";
			entry.dueAt = this.now() + this.dropRetryMs;
			entry.timer = setTimeout(() => { entry.timer = undefined; this.resubmit(key, entry); }, this.dropRetryMs);
			entry.timer.unref?.();
		}
	}

	private resubmit(key: string, entry: Entry): void {
		if (this.entries.get(key) !== entry || entry.state !== "retry-scheduled") return;
		if (this.compactionHold()) return; // `endCompaction` submits it.
		void this.dispatch(entry).then((result) => {
			// A timeout or failed retry send retains ownership. Cancellation also resolves the waiter but revokes ownership.
			if (result === "not-acknowledged" && this.lapsed.get(key) === entry) {
				if (!this.isCurrentMessage(entry)) { this.discard(key, entry); return; }
				entry.drops = Math.max(entry.drops, 2);
				entry.state = "held";
				this.lapsed.delete(key);
				this.entries.set(key, entry);
				this.session?.notify(`${summaryLine(entry.message.content, entry.message.details)}: waiting for you; it is sent with your next prompt`);
			}
		});
	}

	/** An operator prompt started a run: held messages follow it. */
	private release(): void {
		for (const [key, entry] of [...this.entries]) {
			if (entry.state !== "held") continue;
			if (!this.isCurrentMessage(entry)) { this.discard(key, entry); continue; }
			void this.dispatch(entry);
		}
	}

	beginCompaction(): void {
		this.compacting = true;
	}

	endCompaction(): void {
		if (!this.compacting) return;
		this.compacting = false;
		this.advice.pump();
		const now = this.now();
		for (const [key, entry] of this.entries) {
			if (entry.state === "retry-scheduled" && !entry.timer && (entry.dueAt ?? 0) <= now) this.resubmit(key, entry);
		}
	}
}
