import { runtimeDigest } from '../runtime-results.ts';
import { matchTemplate } from './check-catalog.ts';
import type { Criterion, StoryIndex, TemplateProof } from './automatic-contract.ts';
import { clarify, normalize, sections, type Section, type Source } from './story-source.ts';

type Story = Section & { id: string };

function identify(documents: Source[]): Story[] {
	const names = new Set<string>();
	const counts = new Map<string, number>();
	const all = documents.flatMap(source => {
		if (!source.name.trim() || names.has(source.name)) clarify('Use unique document names', source.name);
		names.add(source.name);
		const parsed = sections(source);
		if (!parsed.length) clarify('No story outside examples', source.name, source.text);
		for (const { key } of parsed) if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
		return parsed;
	});
	const ids = new Set<string>();
	return all.map(section => {
		const { document, digest, start, key } = section;
		const id = key && counts.get(key) === 1 ? key : `s-${runtimeDigest([document, digest, start]).slice(0, 20)}`;
		if (ids.has(id) || id.length > 64) clarify('Invalid or colliding story ID', document, id);
		ids.add(id);
		return { ...section, id };
	});
}

function describe(story: Story): string {
	return `${story.document}#${story.id}: ${story.title}`;
}

// Document-local prerequisites take precedence over same-numbered stories in other PRDs.
function resolve(all: Story[], selector: string, owner?: Story): Story {
	const ref = selector.trim();
	const candidates = all.filter(s => {
		const key = normalize(ref.startsWith(`${s.document}#`) ? ref.slice(s.document.length + 1) : ref);
		return key === s.id || key === s.key || key === normalize(s.title);
	});
	const local = candidates.filter(s => s.document === owner?.document);
	const matches = local.length ? local : candidates;
	if (matches.length !== 1) clarify(`Choose one story for ${JSON.stringify(ref.slice(0, 80))}`,
		...(matches.length ? matches : owner ? [owner] : all).map(describe));
	return matches[0];
}

function ordered(all: Story[], selection?: string[]) {
	if (!selection) {
		const numbered = new Set(all.filter(s => s.key).map(s => s.document));
		const unassigned = all.find(s => !s.key && numbered.has(s.document));
		if (unassigned) clarify('Select scope for unassigned section', describe(unassigned),
			(unassigned.items[0] ?? unassigned.prose[0]).text);
	}
	const scope = selection ? selection.map(ref => resolve(all, ref)) : all;
	const remaining = new Set(scope);
	if (!remaining.size || remaining.size !== scope.length) clarify('Select distinct stories', ...scope.map(describe));
	const dependencies = new Map(scope.map(story => {
		const refs = new Set(story.dependencies.map(ref => resolve(all, ref, story)));
		for (const dependency of refs) {
			if (!remaining.has(dependency)) clarify('Prerequisite outside scope', describe(story), describe(dependency), ...story.dependencies);
		}
		return [story, [...refs]];
	}));
	const result = [];
	while (remaining.size) {
		const story = scope.find(s => remaining.has(s) && dependencies.get(s)?.every(d => !remaining.has(d)));
		if (!story) clarify('Dependency cycle', ...[...remaining].map(describe));
		remaining.delete(story);
		result.push({ story, prerequisites: dependencies.get(story) ?? [] });
	}
	return result;
}

function kind(text: string): Criterion['kind'] {
	if (/\b(?:live|paid provider|production)\b/i.test(text)) return 'live';
	if (/\b(?:manually?|manual|human review|visual inspection)\b/i.test(text)) return 'manual';
	return 'automatic';
}

// Only recognize direct contradictions; this is not a semantic verifier.
type Requirement = { source: Criterion; negative: boolean; value?: string };

function validate(c: Criterion, requirements: Map<string, Requirement>) {
	const text = c.text.toLowerCase().replace(/^a\d+:\s*/, '').replace(/[.!]$/, '').replace(/\s+/g, ' ');
	const vague = /^(?:make .+ (?:better|nice|nicer|work|faster)|(?:improve|optimize) (?:it|this|performance|things|the ux)|do (?:stuff|something))$/;
	if (!/\p{L}/u.test(text) || !text.includes(' ') || /^(?:[-*+] |\d+[.)] )?\[[ x]\]$/.test(text) || vague.test(text)) {
		clarify('Specify an observable outcome', c.document, c.title, c.text);
	}
	const statement = text.replace(/\b(?:must|shall|should|do) /, '');
	const negative = /\b(?:not|never|disable)\b/.test(statement);
	const positive = statement.replace(/\b(?:not|never) /, '').replace(/^disable /, 'enable ');
	const scalar = positive.match(/^(.*\b(?:returns?|equals?|is)) (\d+|true|false)$/);
	const key = scalar?.[1] ?? positive;
	const value = scalar?.[2];
	const prior = requirements.get(key);
	if (prior && (prior.value === value ? prior.negative !== negative : !prior.negative && !negative)) {
		conflict(prior.source, c);
	}
	requirements.set(key, { source: c, negative, value });
}

function conflict(a: Criterion, b: Criterion): never {
	const reference = (c: Criterion) => `${c.document}#${c.storyId}@${c.start}: ${c.text}`;
	clarify('Conflicting requirements', reference(a), reference(b));
}

export type ProofTargets = Map<string, { source: Criterion; value: string }>;

// Compare semantic targets, not the output labels of the guest programs. Novel JSON
// values are already serialized with their scalar type; catalog outputs are strings.
export function checkTargets(c: Criterion, targets: ProofTargets, proofs: TemplateProof[]) {
	for (const proof of proofs) {
		if (proof.kind !== 'lasting') continue;
		for (const { key, equals } of proof.assertions) {
			const json = proof.templateId === 'json-property';
			const target = JSON.stringify([proof.paths, json ? proof.parameters.property : key]);
			const value = json ? equals : JSON.stringify(equals);
			const prior = targets.get(target);
			if (prior && prior.value !== value) conflict(prior.source, c);
			targets.set(target, { source: c, value });
		}
	}
}

export function indexStories(documents: Source[], selection?: string[]): StoryIndex {
	const criteria: Criterion[] = [];
	const ids = new Set<string>();
	const requirements = new Map<string, Requirement>();
	const targets = new Map<string, { source: Criterion; value: string }>();
	const completed = new Map<Story, string[]>();
	for (const { story, prerequisites } of ordered(identify(documents), selection)) {
		const { document, digest, title, id: storyId } = story;
		const obligations = [...story.items, ...story.prose].sort((a, b) => a.start - b.start);
		if (!obligations.length) clarify('Missing acceptance criteria', describe(story));
		const after = prerequisites.flatMap(d => completed.get(d) ?? []);
		const primary: string[] = [];
		for (const { start, end, text } of obligations) {
			const id = `c-${runtimeDigest([digest, storyId, start, end]).slice(0, 20)}`;
			if (ids.has(id)) clarify('Criterion ID collision', document, text);
			const criterion = { id, storyId, title, document, digest, start, end, text, after: [...after], kind: kind(text) };
			validate(criterion, requirements);
			checkTargets(criterion, targets, matchTemplate(criterion));
			criteria.push(criterion);
			ids.add(id);
			primary.push(id);
		}
		completed.set(story, primary);
	}
	return { criteria, digest: runtimeDigest(criteria) };
}
