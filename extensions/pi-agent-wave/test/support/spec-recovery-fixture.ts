import { createHash } from 'node:crypto';
import { freezeAdaptiveBuild } from '../../lib/adaptive/build-policy-resolver.ts';
import type { PlanAuthority, ProofUnit } from '../../lib/adaptive/automatic-contract.ts';
import { decodeRecipe, type Recipe } from '../../lib/implementation-spec/contract.ts';
import { indexObligations, type Obligation } from '../../lib/implementation-spec/obligations.ts';
import { compileSpecifications } from '../../lib/implementation-spec/compile.ts';
import { freezeSpecRecoveryPolicy } from '../../lib/implementation-spec/limits.ts';
import { runtimeDigest } from '../../lib/runtime-results.ts';

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const windows = { first: { contextWindow: 32000, maxTokens: 4000 } };
export const specPolicy = freezeAdaptiveBuild({ version: 1, enabled: true, defaults: { profile: 'cohesive' } }, true, ['first'], windows)!;
export const specRecoveryPolicy = freezeSpecRecoveryPolicy({ contextWindow: 32000, maxTokens: 4000 });

export const testPath = 'tests/architecture/test_hook_command_timer.py';
export const scriptPath = 'scripts/time-hook-command.py';
export const helperPath = 'scripts/time-hook-util.py';
export const sourceText = `Add a failing timer test in ${testPath}, then implement ${scriptPath} and ${helperPath}.`;

export function makeAdaptiveSpec(runDirectory: string) {
	const sealed: PlanAuthority = {
		units: [
			{ id: 'timer-red', paths: [testPath], after: [], criterionId: 'source', storyId: 'us-001', kind: 'transitional', checkId: 'timer-red-proof',
				check: { fixture: 'red.py', digest: sha256('red'), expectedExit: 1, assertions: [{ key: 'assertion', equals: 'red' }] } },
			{ id: 'timer-green', paths: [scriptPath, helperPath], after: ['timer-red'], criterionId: 'source', storyId: 'us-001', kind: 'lasting', checkId: 'timer-green-proof',
				check: { fixture: 'green.py', digest: sha256('green'), expectedExit: 0, assertions: [{ key: 'assertion', equals: 'green' }] } },
		] as ProofUnit[],
		sourceDigest: sha256(sourceText), recovery: false, windows,
	};
	const facts: Obligation[] = [
		{ id: 'timer-test', unitId: 'timer-red', kind: 'test', artifacts: [{ path: testPath, action: 'create', symbol: 'test_timer' }],
			collaborators: [], cases: [{ id: 'red', input: 'run timer before implementation', expect: 'fails with assertion' }], exclusions: ['implementation-code'], required: [] },
		{ id: 'timer-script', unitId: 'timer-green', kind: 'implementation', artifacts: [{ path: scriptPath, action: 'create', symbol: 'main() -> int' }],
			collaborators: [], cases: [{ id: 'green', input: 'run timer command', expect: 'exit 0' }], exclusions: ['test-file-edits'], required: [] },
		{ id: 'timer-helper', unitId: 'timer-green', kind: 'implementation', artifacts: [{ path: helperPath, action: 'create', symbol: 'elapsed() -> float' }],
			collaborators: [], cases: [{ id: 'helper', input: 'compute elapsed', expect: 'non-negative duration' }], exclusions: ['dependency-change'], required: [] },
	];
	const redRecipe = decodeRecipe({
		version: 1, unitId: 'timer-red', kind: 'test', obligations: ['timer-test'],
		artifacts: facts[0]!.artifacts, collaborators: [], decisions: [{ choice: 'Assert hook output', basis: 'source', strength: 'suggested' }],
		steps: [{ op: 'arrange', target: 0, detail: 'Stage timer fixture.' }, { op: 'assert', target: 0, detail: 'Assert failing timer output.' }],
		cases: facts[0]!.cases, exclusions: facts[0]!.exclusions, done: { proofRefs: ['timer-red-proof'], predicate: 'all-authorized-proofs-match' },
	});
	const greenRecipe = decodeRecipe({
		version: 1, unitId: 'timer-green', kind: 'implementation', obligations: ['timer-script', 'timer-helper'],
		artifacts: [...facts[1]!.artifacts, ...facts[2]!.artifacts], collaborators: [],
		decisions: [{ choice: 'Keep functions pure', basis: 'design', strength: 'suggested' }],
		steps: [{ op: 'define', target: 0, detail: 'Define timer CLI entry.' }, { op: 'define', target: 1, detail: 'Define elapsed helper.' }, { op: 'return', target: 0, detail: 'Return child exit status.' }],
		cases: [...facts[1]!.cases, ...facts[2]!.cases], exclusions: [...facts[1]!.exclusions, ...facts[2]!.exclusions], done: { proofRefs: ['timer-green-proof'], predicate: 'all-authorized-proofs-match' },
	});
	const ledger = indexObligations(sealed, [{ id: 'source', text: sourceText }], facts);
	const proposal = {
		sourceDigest: ledger.authority.sourceDigest,
		units: ledger.authority.units.map((u, i) => ({ id: u.id, goal: `Deliver ${u.id}`, paths: [...u.paths], after: [...u.after], checks: [u.checkId], recipe: i === 0 ? redRecipe : greenRecipe })),
	};
	const check = compileSpecifications(ledger, proposal, specPolicy);
	if (!check.ok) throw new Error(`fixture must compile: ${JSON.stringify(check)}`);
	const scope = runtimeDigest({ source: ledger.authority.sourceDigest, policy: specPolicy.digest, recovery: specRecoveryPolicy.digest });
	const workflow = {
		version: 1, graph: 'build', inputBudget: 600000, specificationSource: sourceText,
		specRecoveryPolicy,
		specificationCorrection: { directory: runDirectory, runId: 'run-spec-recovery', operationId: 'op-plan-1', scope },
		adaptive: { version: 2, implementationSpecVersion: 1, ledger, policy: specPolicy },
	};
	return { ledger, policy: specPolicy, recoveryPolicy: specRecoveryPolicy, proposal, facts, sealed, sourceText, workflow, scope };
}

export function overflowAdaptiveProposal(base: ReturnType<typeof makeAdaptiveSpec>, marker = 'é'.repeat(700)) {
	const copy = structuredClone(base.proposal);
	(copy.units[1]!.recipe.steps[0] as Recipe['steps'][number] & { detail: string }).detail = marker;
	return copy;
}

export function toolPolicyFor(wf: ReturnType<typeof makeAdaptiveSpec>['workflow']) {
	return {
		node: 'thinker_plan', readOnly: true, adaptive: wf.adaptive, specificationSource: wf.specificationSource,
		specRecovery: wf.specRecoveryPolicy,
	};
}
