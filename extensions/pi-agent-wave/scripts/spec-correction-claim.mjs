// Durable one-shot planner correction claim bridge. Private evidence only; never exposed to a guest.
import { mkdirSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { admitSpecExploration, claimCorrection, claimRecoveryCorrection } from '../lib/implementation-spec/correction.ts';
import { canonical } from '../lib/runtime-results.ts';
import { runtimeDigest } from '../lib/runtime-results.ts';
import { verifyRecoveredProposal } from '../lib/implementation-spec/partition.ts';
// Matches RuntimeContentStore read limit for retained answers (store.ts and lib/adaptive/automatic-graph.ts: 128 * 1024).
const MAX_RECOVERED_ANSWER_BYTES = 128 * 1024;

// Synchronous full-buffer write on fd 1 so pipe replies larger than the 64 KiB kernel pipe buffer never truncate.
// Process exits naturally after the synchronous write loop completes (exit code 0).
function emit(value) {
	const buf = Buffer.from(JSON.stringify(value) + '\n', 'utf8');
	let offset = 0;
	while (offset < buf.length) offset += writeSync(1, buf, offset, buf.length - offset);
}

let output;
try {
	const input = JSON.parse(readFileSync(0, 'utf8'));
	if (input.op === 'admit') {
		output = admitSpecExploration(input.admission ?? {});
	} else {
		mkdirSync(input.directory, { recursive: true, mode: 0o700 });
		const directory = realpathSync(input.directory);
		if (!statSync(directory).isDirectory()) throw new Error('unsafe specification correction directory');
		if (input.op === 'capacity-claim') {
			output = claimRecoveryCorrection(directory, {
				runId: input.runId, operationId: input.operationId, scope: input.scope, implementationSpecVersion: 1,
			}, input.state, input.issues ?? [], input.budget ?? {}, {
				draft: input.draft, policyDigest: input.policyDigest, recoveryDigest: input.recoveryDigest,
			});
		} else if (input.op === 'verify') {
			const claimId = typeof input.claimId === 'string' && /^[a-f0-9]{64}$/.test(input.claimId) ? input.claimId : '';
			const expectedId = runtimeDigest({ runId: input.runId, operationId: input.operationId, scope: input.scope, implementationSpecVersion: 1 });
			if (!claimId || claimId !== expectedId) output = { ok: false, code: 'SPEC_BINDING_STALE' };
			else {
				const recordPath = join(directory, `spec-recovery-${claimId}.json`);
				const st = statSync(recordPath);
				if (!st.isFile() || st.size > 4 * 1024 * 1024) output = { ok: false, code: 'SPEC_CORRECTION_UNCERTAIN' };
				else {
					const record = JSON.parse(readFileSync(recordPath, 'utf8'));
					if (record.version !== 1 || record.claimId !== claimId || record.runId !== input.runId || record.operationId !== input.operationId ||
						record.scope !== input.scope || runtimeDigest(record.draft) !== record.proposalDigest) {
						output = { ok: false, code: 'SPEC_BINDING_STALE' };
					} else if (input.editMode !== undefined) {
						if (input.editMode !== 'capacity-edits' || input.proposal !== undefined) {
							output = { ok: false, code: 'SPEC_CORRECTION_EXHAUSTED' };
						} else {
							output = verifyCapacityEdits(record, input.edits, input.policyDigest, input.recoveryDigest, input.source);
						}
					} else {
						const serialized = typeof input.proposal === 'string' ? input.proposal : JSON.stringify(input.proposal ?? null);
						if (Buffer.byteLength(serialized, 'utf8') > MAX_RECOVERED_ANSWER_BYTES) output = { ok: false, code: 'SPEC_CORRECTION_EXHAUSTED' };
						else output = verifyRecoveredProposal(record, input.proposal, {
							ledger: input.ledger, policy: input.policy, policyDigest: input.policyDigest, recoveryDigest: input.recoveryDigest, source: input.source,
						});
					}
				}
			}
		} else {
			output = claimCorrection(directory, {
				runId: input.runId, operationId: input.operationId, scope: input.scope, implementationSpecVersion: 1,
			}, input.state, input.issues, input.budget);
		}
	}
} catch {
	output = { action: 'block', code: 'SPEC_CORRECTION_UNCERTAIN' };
}
emit(output);

function verifyCapacityEdits(record, edits, policyDigest, recoveryDigest, source) {
	const exhausted = { ok: false, code: 'SPEC_CORRECTION_EXHAUSTED' };
	try {
		const draft = record.draft;
		if (!draft || draft.editMode !== 'capacity-edits' || !Array.isArray(draft.allowedEdits)
			|| !draft.affectedCanonical || typeof draft.affectedCanonical !== 'object' || Array.isArray(draft.affectedCanonical)
			|| !draft.unaffectedCanonical || typeof draft.unaffectedCanonical !== 'object' || Array.isArray(draft.unaffectedCanonical)
			|| !Array.isArray(draft.affectedUnitIds) || !Number.isInteger(draft.recipeCount)) return exhausted;
		if (!Array.isArray(edits) || edits.length !== draft.allowedEdits.length) return exhausted;
		const byId = new Map();
		for (const e of edits) {
			if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).sort().join(',') !== 'id,text'
				|| !Number.isInteger(e.id) || e.id < 0 || typeof e.text !== 'string' || byId.has(e.id)) return exhausted;
			byId.set(e.id, e.text);
		}
		const slices = JSON.parse(draft.slicesCanonical);
		const spans = JSON.parse(draft.spansCanonical);
		const recipes = [];
		for (let i = 0; i < draft.recipeCount; i++) {
			const key = `r:${i}`;
			if (Object.hasOwn(draft.unaffectedCanonical, key)) recipes.push(JSON.parse(draft.unaffectedCanonical[key]));
			else if (Object.hasOwn(draft.affectedCanonical, key) && draft.affectedUnitIds.includes(key)) recipes.push(structuredClone(JSON.parse(draft.affectedCanonical[key])));
			else return exhausted;
		}
		const seenSlots = new Set();
		for (const slot of draft.allowedEdits) {
			if (!slot || !Number.isInteger(slot.id) || !byId.has(slot.id)
				|| !Number.isInteger(slot.recipeIndex) || slot.recipeIndex < 0 || slot.recipeIndex >= draft.recipeCount
				|| slot.field !== 'detail' || !Number.isInteger(slot.stepIndex)
				|| !Number.isInteger(slot.maxBytes) || slot.maxBytes < 64 || slot.maxBytes > 1024) return exhausted;
			const pair = `${slot.recipeIndex}:${slot.stepIndex}`;
			if (seenSlots.has(pair) || !draft.affectedUnitIds.includes(`r:${slot.recipeIndex}`)
				|| Object.hasOwn(draft.unaffectedCanonical, `r:${slot.recipeIndex}`)) return exhausted;
			seenSlots.add(pair);
			const recipe = recipes[slot.recipeIndex];
			if (!Array.isArray(recipe.steps) || slot.stepIndex >= recipe.steps.length || !recipe.steps[slot.stepIndex]) return exhausted;
			const text = byId.get(slot.id);
			if (!/\S/.test(text) || /[\u0000-\u001F\u007F]|```/.test(text)
				|| Buffer.byteLength(text, 'utf8') > slot.maxBytes
				|| Buffer.byteLength(JSON.stringify(text), 'utf8') - 2 > slot.maxBytes) return exhausted;
			recipe.steps[slot.stepIndex].detail = text;
		}
		const rebuilt = { slices, design: { spans, recipes } };
		const result = verifyRecoveredProposal(record, rebuilt, { allowPartition: false, policyDigest, recoveryDigest, source });
		if (!result.ok) return result.code === 'SPEC_BINDING_STALE' ? { ok: false, code: result.code } : exhausted;
		const canonicalText = canonical(rebuilt);
		if (Buffer.byteLength(canonicalText, 'utf8') > MAX_RECOVERED_ANSWER_BYTES) return exhausted;
		return { ok: true, partitionChildCount: 0, canonical: canonicalText };
	} catch {
		return exhausted;
	}
}
