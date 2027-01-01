#!/usr/bin/env node
/** Operator CLI for Wave diagnostic history: logs, inspect, diff, report, replay, grants, stats and deletion. */
import { readSync } from 'node:fs';
import { callDiagnosticsBridge } from '../lib/diagnostics.ts';

interface Parsed {
	command: string;
	positional: string[];
	flags: Record<string, string | boolean>;
}

function parseArgs(argv: readonly string[]): Parsed {
	const [command = 'help', ...rest] = argv;
	const positional: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (arg.startsWith('--')) {
			const key = arg.slice(2);
			const next = rest[i + 1];
			if (next !== undefined && !next.startsWith('--')) {
				flags[key] = next;
				i += 1;
			} else {
				flags[key] = true;
			}
		} else {
			positional.push(arg);
		}
	}
	return { command, positional, flags };
}

function numFlag(v: string | boolean | undefined): number | undefined {
	if (typeof v !== 'string') return undefined;
	const n = Number(v);
	return Number.isFinite(n) ? n : undefined;
}

function readLineSync(): string {
	const buf = Buffer.alloc(256);
	let out = '';
	try {
		while (out.length < 64) {
			const n = readSync(0, buf, 0, 1, null);
			if (n <= 0) break;
			const ch = buf.toString('utf8', 0, n);
			if (ch === '\n') break;
			out += ch;
		}
	} catch {
		return '';
	}
	return out.trim().toLowerCase();
}

function runFreshVmReplay(positional: readonly string[], flags: Record<string, string | boolean>, common: Record<string, unknown>): number {
	const runId = positional[0];
	const attemptId = typeof flags.attempt === 'string' ? flags.attempt : undefined;
	const submissionId = typeof flags.submission === 'string' ? flags.submission : undefined;
	if (!runId || !attemptId || !submissionId) {
		const out = { status: 'refused', code: 'missing-arguments', error: '--execute-in-fresh-vm requires <runId> --attempt <id> --submission <id>' };
		process.stdout.write(JSON.stringify(out) + '\n');
		return 2;
	}
	const pv = callDiagnosticsBridge({ ...common, bridgeAction: 'replay-preview', runId, attemptId, submissionId });
	if (pv.status !== 'ok' || typeof pv.previewToken !== 'string') {
		process.stdout.write(JSON.stringify(pv) + '\n');
		return 1;
	}
	const token = pv.previewToken as string;
	const info = (pv.preview ?? {}) as Record<string, unknown>;
	process.stderr.write(`Approve ONE fresh offline VM execution replay? programSha256=${String(info.programSha256 ?? '')} pinnedImage=${String(info.pinnedImage ?? '')} network=off proposedWrites=[]\nType 'yes' to approve: `);
	const answer = readLineSync();
	process.stderr.write('\n');
	if (answer !== 'yes') {
		const denied = { status: 'refused', code: 'approval-denied', previewToken: token };
		process.stdout.write(JSON.stringify(denied) + '\n');
		return 1;
	}
	const ap = callDiagnosticsBridge({ ...common, bridgeAction: 'replay-approve', previewToken: token, interactiveConfirmed: true });
	if (ap.status !== 'ok') {
		process.stdout.write(JSON.stringify(ap) + '\n');
		return 1;
	}
	const ex = callDiagnosticsBridge({ ...common, bridgeAction: 'replay-execute', runId, previewToken: token }, 120_000);
	process.stdout.write(JSON.stringify(ex) + '\n');
	return ex.status === 'ok' ? 0 : 1;
}

function renderHuman(command: string, out: Record<string, unknown>): string {
	if (command === 'logs') {
		const events = (out.events as Array<{ seq?: number; kind?: string; summary?: string }> | undefined) ?? [];
		if (!events.length) return `status: ${String(out.status)}\n`;
		return events.map((e) => `${String(e.seq ?? '').padStart(4, ' ')}  ${e.kind ?? ''}  ${e.summary ?? ''}`).join('\n') + '\n';
	}
	if (command === 'stats') {
		return `status: ${String(out.status)}\ntotalBytes: ${String(out.totalBytes)} / cap ${String(out.capBytes)}\nsummaries: ${String(out.attemptSummaries)}, active: ${String(out.activeAttempts)}, tombstones: ${String(out.tombstones)}\n`;
	}
	return JSON.stringify(out, null, 2) + '\n';
}

function runLogsFollow(positional: readonly string[], flags: Record<string, string | boolean>, common: Record<string, unknown>): number {
	const runId = positional[0];
	if (!runId) {
		process.stdout.write(JSON.stringify({ status: 'unavailable', stopReason: 'unavailable', events: [] }) + '\n');
		return 1;
	}
	const kinds = typeof flags.kind === 'string' ? [flags.kind] : undefined;
	const severities = typeof flags.severity === 'string' ? [flags.severity] : typeof flags.errors === 'boolean' ? ['error', 'warn'] : undefined;
	const attemptId = typeof flags.attempt === 'string' ? flags.attempt : undefined;
	const basePayload: Record<string, unknown> = {
		...common, bridgeAction: 'events', runId, limit: numFlag(flags.limit) ?? 100,
		kinds, severities,
		stages: typeof flags.stage === 'string' ? [flags.stage] : undefined,
		attemptId,
		operationId: typeof flags.operation === 'string' ? flags.operation : undefined,
	};
	const followTimeoutMs = numFlag(flags['follow-timeout-ms']) ?? 10_000;
	const untilMs = numFlag(flags['until-ms']);
	const deadline = Date.now() + followTimeoutMs;
	let cursor: string | number | undefined = flags.cursor !== undefined ? String(flags.cursor) : undefined;
	const lastSeqByAttempt: Record<string, number> = {};
	const collected: Array<Record<string, unknown>> = [];
	let nextCursor: unknown = null;
	let stopReason = 'timeout';
	const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
	for (let round = 0; round < 500; round += 1) {
		const req: Record<string, unknown> = { ...basePayload };
		if (cursor !== undefined) req.cursor = cursor;
		else if (attemptId && Object.keys(lastSeqByAttempt).length === 1) req.after = lastSeqByAttempt[attemptId];
		const out = callDiagnosticsBridge(req) as { status?: string; events?: Array<Record<string, unknown>>; nextCursor?: unknown; complete?: boolean };
		if (out.status === 'deleted') { stopReason = 'deleted'; break; }
		if (out.status === 'never-recorded') { stopReason = 'unavailable'; break; }
		const evs = Array.isArray(out.events) ? out.events : [];
		const fresh = evs.filter(e => {
			const aid = String(e.attemptId ?? '');
			const s = Number(e.seq ?? 0);
			return s > (lastSeqByAttempt[aid] ?? 0);
		});
		for (const e of fresh) {
			collected.push(e);
			lastSeqByAttempt[String(e.attemptId ?? '')] = Number(e.seq ?? 0);
		}
		if (out.nextCursor !== null && out.nextCursor !== undefined) {
			cursor = typeof out.nextCursor === 'number' ? out.nextCursor : String(out.nextCursor);
			nextCursor = cursor;
		} else {
			nextCursor = null;
			if (!attemptId && Object.keys(lastSeqByAttempt).length === 1) {
				cursor = lastSeqByAttempt[Object.keys(lastSeqByAttempt)[0]];
			}
		}
		if (out.complete === true && fresh.length === 0) { stopReason = 'completed'; break; }
		if (untilMs !== undefined && Date.now() >= untilMs) { stopReason = 'until-ms'; break; }
		if (Date.now() >= deadline) { stopReason = 'timeout'; break; }
		Atomics.wait(sleepBuf, 0, 0, 100);
	}
	const jsonOut = { status: 'recorded', stopReason, events: collected, nextCursor };
	if (flags.json === true) process.stdout.write(JSON.stringify(jsonOut) + '\n');
	else process.stdout.write(renderHuman('logs', jsonOut));
	return 0;
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
	const { command, positional, flags } = parseArgs(argv);
	const graphHome = typeof flags['graph-home'] === 'string' ? flags['graph-home'] as string : undefined;
	const common: Record<string, unknown> = {
		graphHome,
		callerCwd: process.cwd(),
		operatorCli: true,
	};
	if (command === 'replay' && flags['execute-in-fresh-vm'] === true) {
		return runFreshVmReplay(positional, flags, common);
	}
	if (command === 'logs' && flags.follow === true) {
		return runLogsFollow(positional, flags, common);
	}
	let payload: Record<string, unknown>;
	switch (command) {
		case 'logs': {
			const kinds = typeof flags.kind === 'string' ? [flags.kind] : undefined;
			const severities = typeof flags.severity === 'string' ? [flags.severity] : typeof flags.errors === 'boolean' ? ['error', 'warn'] : undefined;
			payload = {
				...common, bridgeAction: 'events', runId: positional[0],
				after: flags.cursor === undefined ? numFlag(flags.after) : undefined,
				cursor: typeof flags.cursor === 'string' || typeof flags.cursor === 'number' ? flags.cursor : undefined,
				limit: numFlag(flags.limit) ?? 100,
				kinds, severities,
				stages: typeof flags.stage === 'string' ? [flags.stage] : undefined,
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
				operationId: typeof flags.operation === 'string' ? flags.operation : undefined,
			};
			break;
		}
		case 'event': {
			payload = {
				...common, bridgeAction: 'event', runId: positional[0],
				eventId: typeof flags.id === 'string' ? flags.id : undefined,
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
			};
			break;
		}
		case 'inspect':
		case 'summary': {
			payload = {
				...common, bridgeAction: 'summary', runId: positional[0],
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
			};
			break;
		}
		case 'diff': {
			payload = {
				...common, bridgeAction: 'diff', runId: positional[0],
				after: flags.from, submissionId: flags.submission,
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
			};
			break;
		}
		case 'transcript': {
			payload = {
				...common, bridgeAction: 'transcript', runId: positional[0],
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
			};
			break;
		}
		case 'trace': {
			payload = {
				...common, bridgeAction: 'trace', runId: positional[0],
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
				submissionId: typeof flags.submission === 'string' ? flags.submission : undefined,
				traceRef: typeof flags.trace === 'string' ? flags.trace : undefined,
			};
			break;
		}
		case 'report': {
			payload = {
				...common, bridgeAction: 'report', runId: positional[0],
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
			};
			break;
		}
		case 'replay': {
			payload = {
				...common, bridgeAction: 'replay', runId: positional[0],
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
			};
			break;
		}
		case 'replay-result': {
			payload = { ...common, bridgeAction: 'replay-result', runId: positional[0] };
			break;
		}
		case 'stats': {
			payload = { ...common, bridgeAction: 'stats' };
			break;
		}
		case 'sweep': {
			payload = { ...common, bridgeAction: 'sweep' };
			break;
		}
		case 'grant': {
			payload = {
				...common, bridgeAction: 'grant', runId: positional[0],
				scope: typeof flags.scope === 'string' ? flags.scope : 'summary',
				workspaceRoot: typeof flags.workspace === 'string' ? flags.workspace : undefined,
				ttlMinutes: numFlag(flags.ttl) ?? 60,
			};
			break;
		}
		case 'revoke': {
			payload = { ...common, bridgeAction: 'revoke', grant: positional[0] };
			break;
		}
		case 'delete': {
			payload = {
				...common, bridgeAction: 'delete', runId: positional[0],
				attemptId: typeof flags.attempt === 'string' ? flags.attempt : undefined,
				confirm: flags.confirm === true,
			};
			break;
		}
		default:
			process.stderr.write('Usage: wave-diagnostics.ts <logs|inspect|summary|event|diff|trace|transcript|report|replay|replay-result|stats|sweep|grant|revoke|delete> [args] [--json] [--graph-home DIR]\n');
			return 2;
	}
	const out = callDiagnosticsBridge(payload);
	if (flags.json) process.stdout.write(JSON.stringify(out) + '\n');
	else process.stdout.write(renderHuman(command, out));
	return (out.status === 'unavailable' || out.status === 'denied' || out.status === 'refused' || out.denied) ? 1 : 0;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')) {
	process.exitCode = main();
}
