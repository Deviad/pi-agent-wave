import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { novelSchema as schema, renderNovel, targetBytes } from './novel-check.ts';
import type { Criterion } from './automatic-contract.ts';
import type { PreparationRequest } from './preparation.ts';
import { adaptiveAfterStartupMs } from './build-policy-resolver.ts';
import { runtimeDigest as digest } from '../runtime-results.ts';

const strict = { additionalProperties: false };
const receipt = Type.Object({ proposal: schema, issued: Type.Integer(), expires: Type.Integer(), issuer: Type.Literal('local-operator'),
	decision: Type.Union([Type.Literal('Approve'), Type.Literal('Deny')]), binding: Type.String() }, strict);
const lifetime = 86_400_000;
const limits = { targetBytes, fixtureBytes: 32768, proposalBytes: 65536, outputBytes: 4096, attemptUpperBoundMs: adaptiveAfterStartupMs };
const sideEffects = 'Python, disposable offline guest; read-only project, no persistent changes. Output must include setup=ok.';
export type ReviewUI = Pick<ExtensionContext['ui'], 'editor' | 'select' | 'confirm'>;
type Scope = { id: string; criterion: Criterion; request: PreparationRequest; catalogDigest: string };

export function fixtureDigest(content: string) {
	return createHash('sha256').update(content).digest('hex');
}

function details(scope: Scope, proposal: Static<typeof schema>, issued: number) {
	const { documents, ...request } = scope.request;
	const proof = renderNovel(proposal);
	const bytes = Buffer.byteLength(proof.fixture);
	if (bytes > limits.fixtureBytes) throw new Error('Fixture too large');
	return { ...scope, request, documents: documents.map(d => ({ name: d.name, digest: fixtureDigest(d.text) })),
		proposal, proof, sideEffects, limits, bytes, digest: fixtureDigest(proof.fixture),
		issued, expires: issued + lifetime, issuer: 'local-operator' };
}

export function approved(scope: Scope, record: unknown, now: number) {
	if (!Value.Check(receipt, record)) throw new Error('Invalid approval');
	const expected = details(scope, record.proposal, record.issued);
	if (record.binding !== digest(expected) || record.expires !== expected.expires) throw new Error('Approval binding changed');
	if (record.decision !== 'Approve') throw new Error(`Approval denied for ${scope.criterion.id}`);
	if (!(now >= record.issued && now < record.expires)) throw new Error(`Approval expired for ${scope.criterion.id}`);
	return expected.proof;
}

// Escape non-ASCII and controls so terminal formatting cannot disguise the reviewed bytes.
function display(value: unknown) {
	return JSON.stringify(value).replace(/[^ -~\n]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export async function reviewCheck(scope: Scope, ui: ReviewUI, clock: () => number) {
	const input = await ui.editor(`JSON property check for ${display(scope.criterion.text)} (equals: printable ASCII string, safe integer, boolean or null; cancel to skip)`,
		display({ path: '', property: '', equals: '' }));
	if (!input) return;
	if (Buffer.byteLength(input) > limits.proposalBytes) throw new Error('Proposal too large');
	const proposal: unknown = JSON.parse(input);
	if (!Value.Check(schema, proposal)) throw new Error('Invalid novel check proposal');
	const issued = clock();
	const review = details(scope, proposal, issued);
	const binding = digest(review);
	const content = display({ ...review, binding });
	for (let offset = 0; offset < content.length; offset += 400) {
		if (await ui.select(content.slice(offset, offset + 400), ['Next', 'Skip']) !== 'Next') return;
	}
	const decision = await ui.select(`Authorize only this check? ${binding}`, ['Skip', 'Deny', 'Approve']);
	if (decision !== 'Approve' && decision !== 'Deny') return;
	const record = { binding, issued, expires: review.expires, issuer: review.issuer, decision, proposal };
	if (decision === 'Approve') approved(scope, record, clock());
	return record;
}
