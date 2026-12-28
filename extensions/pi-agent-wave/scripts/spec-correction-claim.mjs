// Durable one-shot planner correction claim bridge. Private evidence only; never exposed to a guest.
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { claimCorrection } from '../lib/implementation-spec/correction.ts';

try {
	const input = JSON.parse(readFileSync(0, 'utf8'));
	mkdirSync(input.directory, { recursive: true, mode: 0o700 });
	const directory = realpathSync(input.directory);
	if (!statSync(directory).isDirectory()) throw new Error('unsafe specification correction directory');
	const result = claimCorrection(directory, {
		runId: input.runId, operationId: input.operationId, scope: input.scope, implementationSpecVersion: 1,
	}, input.state, input.issues, input.budget);
	console.log(JSON.stringify(result));
} catch {
	console.log(JSON.stringify({ action: 'block', code: 'SPEC_CORRECTION_UNCERTAIN' }));
}
