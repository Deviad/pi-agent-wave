/** Typed bridge from Pi tools and CLI to the Python diagnostic history core. */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');

export function callDiagnosticsBridge(payload: Record<string, unknown>, timeoutMs = 60_000): Record<string, unknown> {
	const script = join(SCRIPTS_DIR, 'diag_cli.py');
	const res = spawnSync('python3', ['-B', script, 'bridge'], {
		input: JSON.stringify(payload),
		encoding: 'utf8',
		timeout: timeoutMs,
		maxBuffer: 64 * 1024 * 1024,
		env: process.env,
	});
	if (res.status !== 0) {
		const detail = (res.stderr || res.stdout || 'diagnostic bridge failed').slice(0, 600);
		return { status: 'unavailable', error: detail };
	}
	try {
		return JSON.parse(res.stdout) as Record<string, unknown>;
	} catch {
		return { status: 'unavailable', error: 'diagnostic bridge returned non-JSON output' };
	}
}

interface DiagnosticsToolParams {
	readonly runId?: string;
	readonly attemptId?: string;
	readonly operationId?: string;
	readonly eventId?: string;
	readonly grantId?: string;
	readonly graphHome?: string;
	readonly view?: string;
	readonly after?: string;
	readonly cursor?: string | number;
	readonly limit?: number;
	readonly kinds?: readonly string[];
	readonly severities?: readonly string[];
	readonly stages?: readonly string[];
	readonly stage?: string;
	readonly severity?: string;
	readonly submissionId?: string;
}

const AGENT_READ_VIEWS = new Set(['summary', 'events', 'event', 'report', 'diff', 'replay-result', 'stats']);

export function handleDiagnosticsTool(params: DiagnosticsToolParams, cwd: string) {
	const view = params.view ?? 'summary';
	if (!AGENT_READ_VIEWS.has(view)) {
		const humanOnly = view === 'replay' || view.startsWith('replay-');
		const body = {
			status: 'denied',
			denied: true,
			error: humanOnly
				? 'Diagnostic replay and fresh-VM execution replay are human-only and run only through interactive scripts/wave-diagnostics.ts.'
				: `Diagnostics view "${view}" is not available to agents; agent diagnostics are read-only (summary, events, event, report, diff, replay-result, stats).`,
		};
		return { content: [{ type: 'text' as const, text: JSON.stringify(body, null, 2) }], details: body };
	}
	if (!params.runId && view !== 'stats') {
		const body = { status: 'denied', denied: true, error: 'runId is required for diagnostics queries' };
		return { content: [{ type: 'text' as const, text: JSON.stringify(body, null, 2) }], details: body };
	}
	const body = callDiagnosticsBridge({
		bridgeAction: view,
		runId: params.runId,
		attemptId: params.attemptId,
		operationId: params.operationId,
		eventId: params.eventId,
		stages: params.stages ?? (params.stage ? [params.stage] : undefined),
		severities: params.severities ?? (params.severity ? [params.severity] : undefined),
		grantId: params.grantId,
		graphHome: params.graphHome,
		cursor: params.cursor,
		after: params.after,
		limit: params.limit,
		kinds: params.kinds,
		submissionId: params.submissionId,
		callerCwd: cwd,
		operatorCli: false,
	});
	return { content: [{ type: 'text' as const, text: JSON.stringify(body, null, 2) }], details: body };
}
