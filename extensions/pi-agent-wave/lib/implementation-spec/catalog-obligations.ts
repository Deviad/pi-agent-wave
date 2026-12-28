import { materialize } from '../adaptive/check-catalog.ts';
import { timerTestSource } from '../adaptive/check-template-timer.ts';
import { hookReferenceSource, hookTestSource } from '../adaptive/check-template-hook.ts';
import { fixtureDigest } from '../adaptive/approval-proposal.ts';
import type { PlanAuthority, TemplateProof } from '../adaptive/automatic-contract.ts';
import { canonical } from '../runtime-results.ts';
import { recipeSchema } from './contract.ts';
import { Value } from 'typebox/value';
import type { Obligation } from './obligations.ts';
import type { Recipe } from './contract.ts';

interface TemplateFacts {
	kind: Recipe['kind'];
	symbol: string;
	action: 'create' | 'modify';
	required: string;
	cases: Array<{ id: string; input: string; expect: string }>;
	exclusions: string[];
}

const timerFacts: Record<string, TemplateFacts> = {
	'timer-red': {
		kind: 'test', symbol: 'test_status', action: 'create',
		required: `Write tests/test_timer.py with this exact canonical test source (each literal \\n below means a newline; same two imports and single def test_status with exact assert call; no __file__, pathlib, os.path, fixtures, helper functions or extra imports — proof checks AST equality): ${timerTestSource.trim().replace(/\n/g, '\\n')}`,
		cases: [
			{ id: 'propagates-7', input: 'argv [sys.executable, "-I", "-B", "-S", "timer.py", "report", sys.executable, "-c", "raise SystemExit(7)"] run in cwd with a working timer.py', expect: 'assert subprocess returncode equals 7 (sys.argv[1] is report file path "report", sys.argv[2:] is child command)' },
			{ id: 'red-when-absent', input: 'timer.py absent from current working directory', expect: 'test_status raises AssertionError so proof exercise exits 42 and proof itself exits 1' },
		],
		exclusions: ['timer.py implementation (owned by the lasting unit)', 'External packages, network access, __file__ paths or pathlib/os.path helpers'],
	},
	'timer-green': {
		kind: 'implementation', symbol: 'main', action: 'create',
		required: 'timer.py stdlib only (os, subprocess, sys, time): sys.argv[1] is the report file path (invoked as timer.py report ...) and sys.argv[2:] is the literal child argv. start = time.monotonic(), status = subprocess.run(sys.argv[2:]).returncode, then fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), write time.monotonic() - start to fd with os.fdopen(fd, "w") and close before exit. Emit nothing on stdout/stderr and raise SystemExit(status).',
		cases: [
			{ id: 'status-0', input: 'argv [sys.executable, "-I", "-B", "-S", "timer.py", "report", sys.executable, "-c", "pass"]', expect: 'exit 0, regular file named report created with mode 0600 and numeric elapsed text, empty stdout/stderr' },
			{ id: 'status-23', input: 'timer.py report <python> -c sleep 0.15 then exit 23 (report is literal sys.argv[1] filename)', expect: 'exit 23, file report mode 0600 with 0.15 <= float(content) <= wall duration, empty stdout/stderr' },
		],
		exclusions: ['Editing tests/test_timer.py (owned by the RED unit)', 'Shell invocation, stdout/stderr prints or non-stdlib dependencies'],
	},
	'hook-red': {
		kind: 'test', symbol: 'test_hook_command_timer', action: 'create',
		required: `Write tests/architecture/test_hook_command_timer.py with this exact canonical test source (each literal \\n below means a newline; exact argv order --output PATH --lane base -- CMD: ${hookTestSource.trim().replace(/\n/g, '\\n')}`,
		cases: [
			{ id: 'codes-0-37', input: 'argv [sys.executable, str(script), "--output", str(tmp_path / str(code)), "--lane", "base", "--", sys.executable, "-c", f"raise SystemExit({code})"] for code in (0, 37)', expect: 'assert result.returncode == code (returncode equals 0 and 37 respectively)' },
			{ id: 'red-when-absent', input: 'scripts/time-hook-command.py missing from repository; run subprocess without pre-checking existence or skipping', expect: 'subprocess runs then assert raises AssertionError after script launch attempt (proof audit sees script and exits 42; proof itself exits 1)' },
		],
		exclusions: ['scripts/time-hook-command.py implementation (owned by the lasting unit)', 'External packages, network access or --lane before --output order'],
	},
	'hook-green': {
		kind: 'implementation', symbol: 'main', action: 'create',
		required: `Implement scripts/time-hook-command.py with this exact reference contract (each literal \\n below means a newline; exact CLI order --output PATH --lane base -- COMMAND with sys.argv[1]="--output", sys.argv[2]=output path, sys.argv[3]="--lane", sys.argv[4]=lane, sys.argv[5]="--", sys.argv[6:]=child argv): ${hookReferenceSource.trim().replace(/\n/g, '\\n')}`,
		cases: [
			{ id: 'literal-boundary', input: 'hook invoked as --output <out> --lane base -- <child argv> with child argv containing "", "a b", "$HOME", "*", "--"', expect: 'child receives exact argv, cwd, env and stdin; stdout/stderr pass through unchanged; hook exits with child status' },
			{ id: 'private-json', input: '--output PATH --lane base -- CMD with PATH outside repository root Path(__file__).resolve().parents[1] and not existing', expect: 'exclusive 0600 regular JSON file <=512 bytes with only lane ("base"), elapsed_ns (int from time.monotonic_ns before/after child) and exit_code (int), no duplicate keys' },
			{ id: 'refuse-unsafe-output', input: '--output PATH --lane base -- CMD where PATH already exists or resolves inside repository root', expect: 'exit code > 0 before launching child; empty stdout; stderr with no Traceback or private/canary text; existing bytes/mode and nonexistence of internal path unchanged' },
		],
		exclusions: ['Editing tests/architecture/test_hook_command_timer.py (owned by the RED unit)', 'Shell evaluation or putting --lane before --output'],
	},
};

function localeFacts(locale: string): TemplateFacts {
	return {
		kind: 'configuration', symbol: 'locale', action: 'modify',
		required: `Keep settings.json a valid JSON object and set top-level key locale to ${locale}`,
		cases: [
			{ id: 'locale-value', input: `settings.json with any other locale value`, expect: `settings['locale'] equals ${locale}` },
			{ id: 'strict-object', input: 'valid JSON object settings document', expect: 'JSON stays parseable with no duplicate keys' },
		],
		exclusions: ['Unrelated settings.json keys', 'Unrelated paths and dependencies'],
	};
}

function factsFor(proof: TemplateProof): TemplateFacts | undefined {
	if (proof.templateId === 'default-locale') {
		const locale = proof.parameters.locale;
		return locale === 'en-GB' || locale === 'it-IT' ? localeFacts(locale) : undefined;
	}
	return Object.hasOwn(timerFacts, proof.templateId) ? timerFacts[proof.templateId] : undefined;
}

const candidates = [
	() => materialize('timer-red', {}),
	() => materialize('timer-green', {}),
	() => materialize('hook-red', {}),
	() => materialize('hook-green', {}),
	() => materialize('default-locale', { locale: 'en-GB' }),
	() => materialize('default-locale', { locale: 'it-IT' }),
];

/**
 * Supplies trusted catalog facts only when every unit matches an approved check-catalog fixture exactly.
 * Returns undefined when any unit uses a novel approved check without built-in catalog metadata.
 */
export function catalogObligations(authority: PlanAuthority): readonly Obligation[] | undefined {
	if (!authority.units.length) return undefined;
	const proofs = candidates.map(build => build());
	const obligations: Obligation[] = [];
	for (const [index, unit] of authority.units.entries()) {
		const matches = proofs.filter(proof => fixtureDigest(proof.fixture) === unit.check.digest);
		if (matches.length !== 1) return undefined;
		const proof = matches[0]!;
		if (canonical(proof.paths) !== canonical(unit.paths) || proof.kind !== unit.kind ||
			proof.expectedExit !== unit.check.expectedExit || canonical(proof.assertions) !== canonical(unit.check.assertions)) return undefined;
		const facts = factsFor(proof);
		if (!facts || (facts.kind === 'test') !== (unit.kind === 'transitional')) return undefined;
		const o: Obligation = {
			id: `ob-${index + 1}`,
			unitId: unit.id,
			kind: facts.kind,
			artifacts: proof.paths.map(path => ({ path, action: facts.action, symbol: facts.symbol })),
			collaborators: [],
			required: [{ choice: facts.required, basis: 'fixture', strength: 'required' }],
			cases: facts.cases,
			exclusions: facts.exclusions,
		};
		if (!Value.Check(recipeSchema, sampleRecipe(o))) return undefined;
		obligations.push(o);
	}
	return obligations;
}

function sampleRecipe(o: Obligation): Recipe {
	const op = o.kind === 'test' ? 'exercise' : o.kind === 'configuration' ? 'validate' : 'validate';
	return {
		version: 1, unitId: o.unitId, kind: o.kind, obligations: [o.id], artifacts: o.artifacts,
		collaborators: o.collaborators, decisions: o.required, steps: [{ op, target: 0, detail: o.required[0]!.choice }],
		cases: o.cases, exclusions: o.exclusions,
		done: { proofRefs: ['proof'], predicate: 'all-authorized-proofs-match' },
	};
}
