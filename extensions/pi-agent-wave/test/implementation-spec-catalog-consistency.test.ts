import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { materialize } from '../lib/adaptive/check-catalog.ts';
import { hookReferenceSource, hookTestSource } from '../lib/adaptive/check-template-hook.ts';
import type { TemplateProof } from '../lib/adaptive/automatic-contract.ts';
import { fixtureDigest } from '../lib/adaptive/approval-proposal.ts';
import { catalogObligations } from '../lib/implementation-spec/catalog-obligations.ts';
import { decodeRecipe, type Recipe } from '../lib/implementation-spec/contract.ts';
import type { Obligation } from '../lib/implementation-spec/obligations.ts';
import type { PlanAuthority } from '../lib/adaptive/automatic-contract.ts';

function authorityFor(proofs: readonly TemplateProof[]): PlanAuthority {
	const units = proofs.map((proof, i) => ({
		id: `u${i}`, storyId: 's', criterionId: `u${i}`, after: i === 0 ? [] : [`u${i - 1}`],
		paths: proof.paths, kind: proof.kind,
		checkId: `check-${i}`,
		check: { fixture: `check-${i}.py`, digest: fixtureDigest(proof.fixture), expectedExit: proof.expectedExit, assertions: proof.assertions },
		text: proof.templateId,
	}));
	return {
		sourceDigest: 'a'.repeat(64), recovery: true,
		criteria: proofs.map((p, i) => ({ id: `u${i}`, text: p.templateId })),
		units,
	} as unknown as PlanAuthority;
}

function recipeFor(o: Obligation): Recipe {
	return {
		version: 1, unitId: o.unitId, kind: o.kind, obligations: [o.id], artifacts: o.artifacts,
		collaborators: o.collaborators, decisions: o.required,
		steps: [{ op: o.kind === 'test' ? 'exercise' : o.kind === 'configuration' ? 'configure' : 'validate', target: 0, detail: o.required[0]!.choice }],
		cases: o.cases, exclusions: o.exclusions,
		done: { proofRefs: ['proof'], predicate: 'all-authorized-proofs-match' },
	};
}

function allObligationsFor(proof: TemplateProof): Obligation {
	const list = catalogObligations(authorityFor([proof]));
	assert.ok(list, `catalogObligations must supply facts for ${proof.templateId}`);
	return list[0]!;
}

function flagPositions(text: string, flags: readonly string[]): number[] {
	return flags.map(flag => text.indexOf(flag));
}

test('hook catalog obligations match executable fixture argument order --output before --lane', () => {
	const red = materialize('hook-red', {});
	const green = materialize('hook-green', {});
	// Ground-truth order comes from the proof fixture invocation itself, not from a hardcoded list.
	const fixtureCall = green.fixture.match(/command = python \+ \[str\(repo \/ script\), ([^\]]+)\]/)!;
	assert.ok(fixtureCall, 'hook-green fixture builds command list');
	const callTokens = [...fixtureCall[1]!.matchAll(/'([^']+)'/g)].map(m => m[1]);
	const fixtureFlags = callTokens.filter(t => t.startsWith('--'));
	assert.deepEqual(fixtureFlags, ['--output', '--lane', '--']);

	const redFacts = allObligationsFor(red);
	const greenFacts = allObligationsFor(green);

	// RED obligation embeds the exact sample test source executed by the proof fixture.
	assert.ok(redFacts.required[0]!.choice.includes(hookTestSource.trim().replace(/\n/g, '\\n')),
		'hook-red required embeds exact canonical test source from hookTestSource');

	// Extract subprocess argv flag order from the canonical sample via Python AST (independent of string search).
	const sampleFlags = execFileSync('python3', ['-c', [
		'import ast, sys',
		't = ast.parse(sys.argv[1])',
		'calls = [n for n in ast.walk(t) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "run"]',
		'vals = [e.value for e in calls[0].args[0].elts if isinstance(e, ast.Constant)]',
		'print(" ".join(v for v in vals if v.startswith("--") or v == "base"))',
	].join('\n'), hookTestSource], { encoding: 'utf8' }).trim();
	assert.equal(sampleFlags, '--output --lane base --', 'canonical sample test itself invokes --output before --lane');

	for (const o of [redFacts, greenFacts]) {
		for (const text of [o.required[0]!.choice, ...o.cases.map(c => c.input)]) {
			if (text.includes('--output') && text.includes('--lane')) {
				assert.ok(text.indexOf('--output') < text.indexOf('--lane'),
					`${o.unitId} text must place --output before --lane (matches fixture): ${text.slice(0, 120)}`);
			}
			assert.ok(!text.includes('--lane base --output'), `${o.unitId} text must never state lane-first invocation`);
		}
	}
});

test('hook-green catalog obligation positional sys.argv mapping and reference match proof controls.good', () => {
	const green = materialize('hook-green', {});
	const referenceInFixture = green.controls.good['scripts/time-hook-command.py']!;
	assert.equal(hookReferenceSource, referenceInFixture, 'exported hookReferenceSource is byte-identical to proof reference control');

	// Extract every positional sys.argv access from the reference implementation; all must be named in required.
	const accesses = [...new Set([...referenceInFixture.matchAll(/sys\.argv\[\d+(?::)?\]/g)].map(m => m[0]))];
	assert.ok(accesses.includes('sys.argv[2]') && accesses.includes('sys.argv[4]') && accesses.includes('sys.argv[6:]'));
	const greenFacts = allObligationsFor(green);
	const required = greenFacts.required[0]!.choice;
	for (const access of accesses) {
		assert.ok(required.includes(access), `hook-green required must name positional ${access} used by reference`);
	}
	assert.ok(required.includes(hookReferenceSource.trim().replace(/\n/g, '\\n')),
		'hook-green required embeds exact reference source AST (\\n-escaped single line)');

	// The executable proof uses guest /scratch paths; Wave's VM gate executes it against controls.good.
	// Prove that the reference body embedded in required parses to the exact byte-identical reference AST:
	// verify only the trailing Python source after the prefix label (extract by splitting at '): '):
	const embedded = required.slice(required.indexOf('): ') + 3).replace(/\\n/g, '\n');
	assert.equal(execFileSync('python3', ['-c',
		'import ast, sys; print(ast.dump(ast.parse(sys.argv[1])) == ast.dump(ast.parse(sys.argv[2])))',
		embedded, hookReferenceSource], { encoding: 'utf8' }).trim(), 'True', 'embedded reference body parses to the exact reference AST');
});

test('every catalog template obligation has fixture-consistent flag order and passes full decodeRecipe validation', () => {
	const proofs: TemplateProof[] = [
		materialize('timer-red', {}),
		materialize('timer-green', {}),
		materialize('hook-red', {}),
		materialize('hook-green', {}),
		materialize('default-locale', { locale: 'en-GB' }),
		materialize('default-locale', { locale: 'it-IT' }),
	];
	for (const proof of proofs) {
		const o = allObligationsFor(proof);
		// Full validator (schema, SPEC_CAPACITY 1024-byte strings, no control chars, references, steps).
		assert.doesNotThrow(() => decodeRecipe(recipeFor(o)), `${proof.templateId} sample recipe passes decodeRecipe`);

		// Generic invariant: any pair of distinct '--flag' tokens co-occurring in proof.fixture in a fixed
		// CLI order must not be reversed in required or case input strings.
		const distinctFlags = [...new Set([...proof.fixture.matchAll(/'(--[a-z][a-z-]*)'/g)].map(m => m[1]))];
		for (let i = 0; i < distinctFlags.length; i++) {
			for (let j = i + 1; j < distinctFlags.length; j++) {
				const [a, b] = [distinctFlags[i]!, distinctFlags[j]!];
				// Confirm fixture actually contains the ordered pair a ... b adjacently or in a flag list before asserting order.
				const pairRe = new RegExp(`'${a}'[^\\n\\]]{0,80}'${b}'`);
				if (!pairRe.test(proof.fixture)) continue;
				for (const text of [o.required[0]!.choice, ...o.cases.map(c => c.input)]) {
					if (!text.includes(a) || !text.includes(b)) continue;
					const [pa, pb] = flagPositions(text, [a, b]);
					assert.ok(pa < pb, `${proof.templateId} reverses fixture flag order ${a} before ${b} in: ${text.slice(0, 120)}`);
				}
			}
		}
	}
});
