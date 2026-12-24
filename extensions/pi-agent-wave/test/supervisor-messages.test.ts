import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { captureMessage, failureMessage } from "../lib/auto-collect.ts";
import type { RuntimeAttempt } from "../lib/runtime-results.ts";
import { resourcePreparationContract, supervisorContract } from "../contract.ts";
import {
	commandDetails,
	renderSupervisorMessage,
	sanitizeForDisplay,
	SUPERVISOR_MESSAGE_TYPE,
	SupervisorMessenger,
	type MessengerSession,
	type SupervisorMessage,
	type SupervisorMessageDetails,
	type SupervisorMessageKind,
} from "../lib/supervisor-messages.ts";

describe("parked summaries", () => {
	test('withholds only advice in a mixed turn and discards stale actionable messages', () => {
		const messenger = new SupervisorMessenger();
		messenger.attach(session());
		const advisory = wake('claim', 'parked-summary');
		const item = started(advisory);
		const user = { role: 'user' };
		const results: string[] = [];
		messenger.submitAdvice({ key: 'test', prepare: () => advisory, start: () => true, finish: event => results.push(event) });
		messenger.messageStart(item);
		assert.deepEqual(messenger.filterContext([item], () => true), [item]);
		assert.deepEqual(messenger.filterContext([user, item], () => true), [user]);
		assert.deepEqual(results, ['unavailable']);
		assert.equal(messenger.blocksTools(), false);
		assert.deepEqual(messenger.filterContext([item, started(wake('obsolete')), user], () => false), [user]);
	});
	for (const mode of ["text", "empty", "tools", "error", "mixed", "aborted"]) {
		test(`isolated ${mode} response cannot confirm another purpose`, () => {
			const messenger = new SupervisorMessenger();
			const s = session(false);
			messenger.attach(s);
			const events: string[] = [];
			const message = wake("summary-key", "parked-summary");
			messenger.submitAdvice({ key: "a", prepare: () => message, start: () => true, finish: event => events.push(event) });
			assert.equal(s.sent.length, 0);
			s.idle = true;
			messenger.agentSettled();
			assert.equal(s.sent.length, 1);
			messenger.messageStart({ role: "custom", customType: SUPERVISOR_MESSAGE_TYPE, details: message.details });
			assert.equal(messenger.blocksTools(), true);
			if (mode === "mixed") messenger.messageStart({ role: "user" });
			messenger.messageEnd({ role: "assistant", stopReason: ["error", "aborted"].includes(mode) ? mode : "stop", content: [{ type: mode === "tools" ? "toolCall" : "text", text: mode === "empty" ? " " : "advice" }] });
			if (mode === 'tools' || mode === 'error') {
				assert.equal(messenger.blocksTools(), true, 'continuations remain isolated until settled');
				const user = { role: 'user' };
				const continuation = messenger.filterContext([user, { role: 'assistant' }, started(message), { role: 'assistant' }], () => false);
				assert.ok(!continuation.includes(user));
			}
			messenger.agentSettled();
			messenger.messageStart({ role: "user" });
			assert.equal(messenger.blocksTools(), false);
			messenger.messageEnd({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "other" }] });
			assert.deepEqual(events, [mode === "text" ? "answered" : "unavailable"]);
		});
	}
});

const theme = { fg: (_color: string, text: string) => text } as const;
const options = (expanded: boolean) => ({ expanded, keyHint: (_binding: string, description: string) => `ctrl+o ${description}` });

function wake(attemptKey: string, kind: SupervisorMessageKind = "worker-result"): SupervisorMessage {
	return {
		content: `[delegate-graph] worker result captured with no prompt: run run_abcdef12-3456, attempt ${attemptKey}.\nline two`,
		details: { kind, deliveryKey: attemptKey, attemptKey, runId: "run_abcdef12-3456", operationId: "op_1", node: "thinker_plan", candidateId: "cand_1", candidateKind: "research", answerBytes: 16384 },
	};
}

/** A session that records what it was given and reports idleness as the test says. */
function session(idle = true): MessengerSession & { sent: SupervisorMessage[]; notes: string[]; idle: boolean } {
	const state = {
		sent: [] as SupervisorMessage[], notes: [] as string[], idle,
		send(message: SupervisorMessage) { state.sent.push(message); },
		isIdle() { return state.idle; },
		notify(text: string) { state.notes.push(text); },
	};
	return state;
}

function started(message: SupervisorMessage) {
	return { role: "custom", customType: SUPERVISOR_MESSAGE_TYPE, details: message.details };
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("supervisor message rendering", () => {
	const kinds: SupervisorMessageKind[] = ["worker-result", "worker-result-failed", "supervisor-contract", "resource-preparation", "resume"];
	for (const kind of kinds) {
		test(`${kind}: two lines collapsed, the full text expanded`, () => {
			const details: SupervisorMessageDetails = kind.startsWith("worker") ? wake("a1", kind).details : { ...commandDetails(kind as "resume", { runId: "run_abcdef12-3456", graph: "build" }) };
			const content = kind === "worker-result-failed" ? "[delegate-graph] worker result not captured: run x.\nreason: worker died\nrecovery: op=collect" : "first line\nsecond line\nthird line";
			const collapsed = renderSupervisorMessage({ content, details }, options(false), theme);
			assert.ok(collapsed);
			const lines = collapsed.render(200);
			assert.ok(lines.length <= 2, `collapsed shows ${lines.length} lines`);
			assert.match(lines[0], /^\[delegate-graph\] /);
			assert.match(lines[0], /run abcdef12/);
			if (kind === "worker-result") assert.match(lines[0], /thinker_plan · research · 16384 bytes/);
			if (kind === "worker-result-failed") assert.match(lines[0], /thinker_plan · worker died/);
			const expanded = renderSupervisorMessage({ content, details }, options(true), theme)!.render(200);
			for (const line of content.split("\n")) assert.ok(expanded.includes(line), `expanded shows ${line}`);
		});
	}

	test("terminal control sequences in a retained answer never reach the rendered lines", () => {
		const content = "answer \u001b[31mred\u001b[0m \u001b]8;;http://evil\u0007link\u001b]8;;\u0007 bell\u0007 end";
		for (const expanded of [false, true]) {
			const lines = renderSupervisorMessage({ content, details: wake("a2").details }, options(expanded), theme)!.render(200);
			for (const line of lines) assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(line), JSON.stringify(line));
		}
		assert.equal(sanitizeForDisplay("a\u001b[2Jb\u009bc"), "abc");
	});

	test("a message whose details are not Wave's falls back to Pi's default renderer", () => {
		assert.equal(renderSupervisorMessage({ content: "x", details: { kind: "other" } }, options(false), theme), undefined);
	});
});

describe("message text is unchanged", () => {
	test("failureMessage output is byte-identical", () => {
		assert.equal(failureMessage("run_1", "op_1", "implement", "key", "boom", "do X"), "[delegate-graph] worker result not captured: run run_1, operation op_1 (node implement), attempt key.\nreason: boom\nrecovery: do X");
	});

	test("the contract texts are byte-identical to the user-message era", () => {
		// Digests taken from contract.ts at f8d6f15, before the messages became custom messages.
		const digest = (text: string) => createHash("sha256").update(text).digest("hex");
		assert.equal(digest(supervisorContract("run_1", "build", "task")), "50369413a3fa92c9bb3d07f23db3783387442cf906cff329e129cfef4d56f61a");
		assert.equal(digest(resourcePreparationContract({ story: "s", graph: "build", task: "t", modelPolicy: { kind: "auto" }, dispatchWorkspaceRoot: "/w" }, [])), "e7f0ca802f225db6b296472967d54d0d4a275e92cf39ac3db3eab26636bd81f3");
	});

	test("captureMessage output is byte-identical to the user-message era", () => {
		// Digests of f8d6f15's captureMessage for the same inputs: a whole answer, a truncated one and none.
		const digest = (text: string) => createHash("sha256").update(text).digest("hex");
		const attempt: Pick<RuntimeAttempt, "attemptKey" | "candidateId" | "candidate" | "processState" | "acceptance"> = { attemptKey: "attempt_1", candidateId: "candidate_1", candidate: { kind: "research" }, processState: "exited", acceptance: "pending" };
		const shown = (brief: Record<string, unknown>) => digest(captureMessage("run_1", "op_1", attempt, brief));
		assert.equal(shown({ node: "thinker_plan", decide: { op: "decide", runId: "run_1", operationId: "op_1" }, answer: "plan: one\nslice", answerBytes: 15, answerTruncated: false }), "2b7de2cc446b3d7970f859a28139eac48c4cdc73b6a91f2c012f1935d1d9c3ca");
		assert.equal(shown({ node: "review", decide: { op: "decide" }, answer: "x".repeat(40), answerBytes: 90000, answerTruncated: true }), "0056229a48d8a661bd39bb56ca661a8bd969a04a53d8925903a72760597f8be2");
		assert.equal(shown({ node: "implement", decide: { op: "decide" }, answer: null, answerBytes: 0 }), "6d8715e6a352d6b4f1f61063b6f61b2e90ce1f3a418f68a77b746057bcf729e5");
	});

	test("no shipped source calls pi.sendUserMessage", () => {
		const root = new URL("..", import.meta.url).pathname;
		const files = [...readdirSync(root).filter((name) => name.endsWith(".ts")).map((name) => join(root, name)), ...readdirSync(join(root, "lib")).filter((name) => /\.(ts|mjs)$/.test(name)).map((name) => join(root, "lib", name))];
		for (const file of files) assert.ok(!/\.sendUserMessage\(/.test(readFileSync(file, "utf8")), `${file} calls sendUserMessage`);
	});
});

describe("supervisor messenger", () => {
	test("an idle session must start the message; the model's answer confirms it", async () => {
		const s = session();
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 200 });
		messenger.attach(s);
		let confirmed = 0;
		const message = wake("k1");
		const result = messenger.submit(message, () => { confirmed += 1; });
		assert.equal(s.sent.length, 1);
		messenger.messageStart(started(message));
		assert.equal(await result, "started");
		assert.equal(confirmed, 0, "a start alone is not a delivery");
		messenger.messageEnd({ role: "assistant", stopReason: "stop" });
		assert.equal(confirmed, 1);
		assert.equal(messenger.state("k1"), null);
	});

	test("matching is by delivery key, never by text", async () => {
		const s = session();
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 50 });
		messenger.attach(s);
		const message = wake("k2");
		const result = messenger.submit(message);
		messenger.messageStart({ role: "custom", customType: SUPERVISOR_MESSAGE_TYPE, details: { ...message.details, deliveryKey: "other" } });
		messenger.messageStart({ role: "user" });
		assert.equal(await result, "not-acknowledged");
	});

	test("an idle session that does not start the message in time: not delivered, may be submitted again", async () => {
		const s = session();
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 30 });
		messenger.attach(s);
		assert.equal(await messenger.submit(wake("k3")), "not-acknowledged");
		assert.equal(messenger.state("k3"), null);
		const again = messenger.submit(wake("k3"));
		assert.equal(s.sent.length, 2);
		messenger.messageStart(started(wake("k3")));
		assert.equal(await again, "started");
	});

	test("a provider error is not a delivery and the message is not sent again; the next good answer records it", async () => {
		const s = session();
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 200 });
		messenger.attach(s);
		let confirmed = 0;
		const message = wake("k4");
		const result = messenger.submit(message, () => { confirmed += 1; });
		messenger.messageStart(started(message));
		await result;
		messenger.messageEnd({ role: "assistant", stopReason: "error" });
		assert.equal(confirmed, 0);
		assert.equal(s.notes.length, 1);
		assert.match(s.notes[0], /model call failed/);
		assert.equal(await messenger.submit(message), "in-flight", "a sweep does not resend it");
		assert.equal(s.sent.length, 1);
		messenger.messageEnd({ role: "assistant", stopReason: "error" });
		assert.equal(s.notes.length, 1, "notified once");
		messenger.messageEnd({ role: "assistant", stopReason: "stop" });
		assert.equal(confirmed, 1);
	});

	test("a queued message is neither timed out nor resubmitted while the turn runs; it resolves at its start", async () => {
		const s = session(false);
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 20, dropRetryMs: 20 });
		messenger.attach(s);
		let confirmed = 0;
		const message = wake("k5");
		assert.equal(await messenger.submit(message, () => { confirmed += 1; }), "queued");
		await tick(60);
		assert.equal(messenger.state("k5"), "queued");
		assert.equal(await messenger.submit(message), "in-flight");
		assert.equal(s.sent.length, 1);
		messenger.messageStart(started(message));
		messenger.messageEnd({ role: "assistant", stopReason: "stop" });
		assert.equal(confirmed, 1);
	});

	test("first drop is resubmitted once; second drop is held until an operator prompt starts a run", async () => {
		const s = session(false);
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 200, dropRetryMs: 20 });
		messenger.attach(s);
		let confirmed = 0;
		const message = wake("k6");
		await messenger.submit(message, () => { confirmed += 1; });
		messenger.agentSettled();
		assert.equal(messenger.state("k6"), "retry-scheduled");
		await tick(50);
		assert.equal(s.sent.length, 2, "resubmitted once after the pause");
		assert.equal(messenger.state("k6"), "queued", "the session was still busy, so it queued again");
		messenger.agentSettled();
		assert.equal(messenger.state("k6"), "held");
		assert.equal(s.notes.length, 1);
		assert.match(s.notes[0], /thinker_plan/);
		assert.match(s.notes[0], /run abcdef12/);
		await tick(50);
		assert.equal(s.sent.length, 2, "no further automatic submission");
		assert.equal(await messenger.submit(message), "held", "a sweep does not resubmit a held message");
		messenger.messageStart({ role: "user" });
		assert.equal(s.sent.length, 3, "released as a follow-up to the operator's run");
		messenger.messageStart(started(message));
		messenger.messageEnd({ role: "assistant", stopReason: "stop" });
		assert.equal(confirmed, 1);
	});

	test("a late start of an earlier copy acknowledges the attempt; at most one duplicate results", async () => {
		const s = session();
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 20 });
		messenger.attach(s);
		let confirmed = 0;
		const message = wake("k7");
		assert.equal(await messenger.submit(message, () => { confirmed += 1; }), "not-acknowledged");
		// The earlier copy starts after the session gave up on it (abort without clearing the queue).
		messenger.messageStart(started(message));
		messenger.messageEnd({ role: "assistant", stopReason: "stop" });
		assert.equal(confirmed, 1);
		assert.equal(s.sent.length, 1, "no second copy was sent");
	});

	test("nothing is submitted during compaction; the hold ends at session_compact or an idle session", async () => {
		const s = session();
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 20 });
		messenger.attach(s);
		s.idle = false;
		messenger.beginCompaction();
		assert.equal(await messenger.submit(wake("k8")), "compaction-hold");
		assert.equal(s.sent.length, 0);
		assert.equal(messenger.state("k8"), null, "nothing recorded and no backoff spent");
		messenger.endCompaction();
		assert.equal(messenger.compactionHold(), false);
		messenger.beginCompaction();
		s.idle = true;
		assert.equal(messenger.compactionHold(), false, "an idle session ends a hold whose end event was missed");
	});

	test("a drop retry due during compaction waits for the hold to end", async () => {
		const s = session(false);
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 200, dropRetryMs: 10 });
		messenger.attach(s);
		await messenger.submit(wake("k9"));
		messenger.agentSettled();
		messenger.beginCompaction();
		await tick(30);
		assert.equal(s.sent.length, 1, "held while compacting");
		messenger.endCompaction();
		assert.equal(s.sent.length, 2, "submitted when the hold ends");
	});

	test("a new session forgets the previous one's messages", async () => {
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 200 });
		messenger.attach(session(false));
		await messenger.submit(wake("k10"));
		messenger.attach(session());
		assert.equal(messenger.state("k10"), null);
	});
});

describe("stale run suppression", () => {
	for (const staleAt of ["start", "answer", "provider recovery"]) {
		test(`currency lost at ${staleAt} prevents confirmation`, async () => {
			const messenger = new SupervisorMessenger();
			const message = wake("stale");
			let current = true, confirmed = 0;
			messenger.attach(session(false));
			messenger.setCurrentPredicate(() => current);
			await messenger.submit(message, () => confirmed++);
			current = staleAt !== "start";
			messenger.messageStart(started(message));
			if (staleAt === "provider recovery") messenger.messageEnd({ role: "assistant", stopReason: "error" });
			current = staleAt === "start"; // A rejected start cannot be revived by later currency.
			messenger.messageEnd({ role: "assistant", stopReason: "stop" });
			assert.equal(confirmed, 0);
			assert.equal(messenger.state("stale"), null);
		});
	}

	for (const idle of [true, false]) {
		test(`throwing ${idle ? "idle" : "busy"} retry stays held until the next prompt`, async (t) => {
			const messenger = new SupervisorMessenger({ dropRetryMs: 1 });
			t.after(() => messenger.reset());
			const s = session(false);
			messenger.attach(s);
			const message = wake("command", "resume");
			let confirmations = 0;
			await messenger.submit(message, () => confirmations++);
			s.idle = idle;
			const send = s.send;
			s.send = () => { throw new Error("retry refused"); };
			messenger.agentSettled();
			await tick(20);
			assert.equal(messenger.state("command"), "held");
			assert.equal(s.notes.length, 1);
			assert.equal(confirmations, 0);
			s.send = send;
			messenger.messageStart({ role: "user" });
			assert.equal(s.sent.length, 2);
			messenger.messageStart(started(message));
			messenger.messageEnd({ role: "assistant", stopReason: "stop" });
			assert.equal(confirmations, 1);
		});
	}

	for (const action of ["cancel", "reset", "replace", "timeout"]) {
		test(`idle retry continuation respects ${action} with a still-current predicate`, async (t) => {
			const messenger = new SupervisorMessenger({ dropRetryMs: 1, ackTimeoutMs: action === "timeout" ? 5 : 5000 });
			t.after(() => messenger.reset());
			const s = session(false);
			messenger.attach(s);
			await messenger.submit(wake("retry"));
			s.idle = true;
			messenger.agentSettled();
			await tick(20);
			if (action === "timeout") {
				// The retry timer itself may have run late under load. Give its new acknowledgement timer a turn.
				await tick(15);
				assert.equal(messenger.state("retry"), "held");
				return;
			}
			assert.equal(messenger.state("retry"), "awaiting-start");
			if (action === "reset") messenger.reset();
			else assert.equal(messenger.cancelWhere(() => true), 1);
			if (action === "replace") {
				s.idle = false;
				await messenger.submit(wake("retry"));
			}
			await Promise.resolve();
			assert.equal(messenger.state("retry"), action === "replace" ? "queued" : null);
			messenger.messageStart({ role: "user" });
			assert.equal(s.sent.length, action === "replace" ? 3 : 2);
		});
	}
	test("held entry for a cancelled run is never sent on user messageStart release, and predicate survives reset", async () => {
		const s = session(false);
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 20, dropRetryMs: 5 });
		messenger.attach(s);
		let current = true;
		messenger.setCurrentPredicate(() => current);
		let confirmed = 0;
		const message = wake("stale-held");
		await messenger.submit(message, () => { confirmed += 1; });
		messenger.agentSettled();
		await tick(15);
		messenger.agentSettled();
		assert.equal(messenger.state("stale-held"), "held");
		current = false;
		messenger.reset();
		assert.equal(messenger.state("stale-held"), null);
		// Re-create a held entry, then verify predicate (still installed after reset) blocks release.
		messenger.attach(s);
		current = true;
		void messenger.submit(message, () => { confirmed += 1; });
		messenger.agentSettled();
		await tick(15);
		messenger.agentSettled();
		assert.equal(messenger.state("stale-held"), "held");
		current = false;
		const sentBefore = s.sent.length;
		messenger.messageStart({ role: "user" });
		await tick(20);
		assert.equal(s.sent.length, sentBefore, "non-current held message is discarded, never released");
		assert.equal(messenger.state("stale-held"), null);
		assert.equal(confirmed, 0, "discarded message is never confirmed");
	});

	test("cancelWhere removes entries from both maps, resolves submit waiter not-acknowledged, never confirms or resurrects", async () => {
		const s = session(false);
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 15, dropRetryMs: 5 });
		messenger.attach(s);
		let confirmed = 0;
		const message = wake("cancel-where-key");
		const pending = messenger.submit(message, () => { confirmed += 1; });
		// message_start before ack timeout clears the ack timer so entry is 'started'; use queued path too.
		messenger.messageStart(started(message));
		await pending;
		assert.equal(messenger.cancelWhere((m) => m.details.runId === message.details.runId), 1);
		assert.equal(messenger.cancelWhere((m) => m.details.runId === message.details.runId), 0);
		assert.equal(messenger.state("cancel-where-key"), null);

		// Queued entry cancelled before messageEnd and before agentSettled retry timer fires.
		const s2 = session(false);
		const m2 = new SupervisorMessenger({ ackTimeoutMs: 10, dropRetryMs: 5 });
		m2.attach(s2);
		let confirmed2 = 0;
		const msg2 = wake("queued-cancel");
		await m2.submit(msg2, () => { confirmed2 += 1; });
		const before = s2.sent.length;
		assert.equal(m2.cancelWhere(() => true), 1);
		m2.agentSettled();
		await tick(40);
		m2.filterContext([{ role: "user" }, started(msg2)], () => false);
		m2.messageStart(started(msg2)); // late message_start for a lapsed or discarded key
		m2.messageEnd({ role: "assistant", stopReason: "stop" });
		await tick(40);
		assert.equal(m2.state("queued-cancel"), null);
		assert.equal(s2.sent.length, before);
		assert.equal(confirmed2, 0);
	});

	test("lapsed entry is not re-adopted by late message_start when non-current", async () => {
		const s = session();
		const messenger = new SupervisorMessenger({ ackTimeoutMs: 10, dropRetryMs: 5 });
		messenger.attach(s);
		let current = true;
		messenger.setCurrentPredicate(() => current);
		let confirmed = 0;
		const message = wake("lapsed-stale");
		assert.equal(await messenger.submit(message, () => { confirmed += 1; }), "not-acknowledged");
		current = false;
		messenger.messageStart(started(message));
		messenger.messageEnd({ role: "assistant", stopReason: "stop" });
		assert.equal(confirmed, 0);
		assert.equal(messenger.state("lapsed-stale"), null);
	});
});
