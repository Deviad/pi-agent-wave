import type { VmProgress } from '../vm-progress.ts';
import type { CompiledSlice, ProofUnit } from './automatic-contract.ts';

const reasons = new Set(['manual', 'opt-out', 'compatible', 'not-build', 'independent-review', 'not-repository',
	'branch', 'network', 'services', 'model-readable', 'unsupported-adapter', 'rollout-disabled']);

export type AutomaticFacts = {
	mode: 'auto' | 'ordinary' | 'v1';
	reason: string;
	storyId?: string;
	steps: string[];
	stepStories?: Record<string, string>;
	proofCount?: number;
	pending: number;
	recovery: 'off' | 'allowed' | 'reverify' | 'repair';
};

/** Control.verified counts criteria, not activations. The compiler names fallback leaves
 * after their proof units; a repair runs just one atomic lasting proof. */
export function projectionScope(slice: CompiledSlice, units: ProofUnit[], repair?: ProofUnit) {
	if (repair) return { steps: [repair.id], stepStories: { [repair.id]: repair.storyId }, proofCount: 1 };
	const byId = new Map(units.map(unit => [unit.id, unit]));
	const stories = new Map<string, string>();
	let proofCount = 0;
	for (const step of slice.steps) {
		for (const id of step.criteria) {
			const unit = byId.get(id);
			if (!unit) continue;
			stories.set(id, unit.storyId);
			stories.set(step.id, unit.storyId);
			proofCount++;
		}
	}
	return { steps: [...stories.keys()], stepStories: Object.fromEntries(stories), proofCount };
}

function count(value: number): number | '?' {
	return Number.isSafeInteger(value) && value >= 0 ? value : '?';
}

/** Only frozen codes and attempt-matched broker counters belong here, never task or proposal text. */
export function automaticView(facts: AutomaticFacts | undefined, progress?: Pick<VmProgress, 'adaptive'>): string | undefined {
	if (!facts) return;
	const mode = ['auto', 'ordinary', 'v1'].includes(facts.mode) ? facts.mode : '?';
	const recovery = ['off', 'allowed', 'reverify', 'repair'].includes(facts.recovery) ? facts.recovery : '?';
	const reason = reasons.has(facts.reason) ? facts.reason : '?';
	const sample = progress?.adaptive;
	const total = facts.proofCount ?? facts.steps.length;
	const current = sample && mode !== 'ordinary' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(sample.step) &&
		facts.steps.includes(sample.step) && count(sample.verified) !== '?' && sample.verified <= total ? sample : undefined;
	const storyId = (current && facts.stepStories?.[current.step]) ?? facts.storyId;
	const story = storyId && /^(?:us-\d{1,60}|s-[0-9a-f]{20})$/.test(storyId) ? storyId : '-';
	const verified = current?.verified ?? (total ? '?' : 0);
	const remaining = verified === '?' ? '?' : total - verified;
	return `mode ${mode} (${reason}) · story ${story} · step ${current?.step ?? '-'} · verified ${verified} · remaining ${remaining} · pending approval ${count(facts.pending)} · recovery ${recovery}`;
}
