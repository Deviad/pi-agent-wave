import { runtimeDigest } from '../runtime-results.ts';
import type { Criterion, TemplateProof } from './automatic-contract.ts';
import { timerProof } from './check-template-timer.ts';

const timer = 'Preserve command status and report private elapsed time in timer.py with a failing test in tests/test_timer.py.';
const locales = ['en-GB', 'it-IT'];

function localeProof(locale: string): TemplateProof {
	return {
		templateId: 'default-locale', version: '1', parameters: { locale }, paths: ['settings.json'],
		kind: 'lasting', expectedExit: 0, assertions: [{ key: 'locale', equals: locale }],
		controls: {
			good: { 'settings.json': JSON.stringify({ locale }) },
			bad: { 'settings.json': '{"locale":"other"}' },
		},
		fixture: `import sys
sys.path = [p for p in sys.path if p.startswith('/usr/')]
import json

def unique(items):
    if len(dict(items)) != len(items):
        raise ValueError('duplicate key')
    return dict(items)

def invalid(value):
    raise ValueError('invalid JSON')

with open('settings.json', encoding='utf-8') as stream:
    settings = json.load(stream, object_pairs_hook=unique, parse_constant=invalid)
if not isinstance(settings, dict) or settings.get('locale') != ${JSON.stringify(locale)}:
    print(json.dumps({'failure':'locale'}))
    sys.exit(2)
print(json.dumps({'setup':'ok', 'locale':settings['locale']}))
`,
	};
}

function buildProof(templateId: string, parameters: Record<string, string>): TemplateProof {
	if (parameters && Object.getPrototypeOf(parameters) === Object.prototype) {
		const keys = Reflect.ownKeys(parameters);
		if ((templateId === 'timer-red' || templateId === 'timer-green') && !keys.length) return timerProof(templateId);
		if (templateId === 'default-locale' && keys.length === 1 && keys[0] === 'locale') {
			const locale = Object.getOwnPropertyDescriptor(parameters, 'locale')?.value;
			if (typeof locale === 'string' && locales.includes(locale)) return localeProof(locale);
		}
	}
	throw new Error('[needs_clarification] unsupported check template or parameters');
}

const contracts = [
	{ text: timer, build: () => [buildProof('timer-red', {}), buildProof('timer-green', {})] },
	...locales.map(locale => ({ text: `Set the default locale in settings.json to ${locale}.`,
		build: () => [buildProof('default-locale', { locale })] })),
];

// Updating the approval pin requires reviewing the complete set of rendered variants and controls.
export const catalogDigest = '832c6553bf976488129e22e28a74938e296ef776206d31d5a724fbfbdc8b3932';
const approved = runtimeDigest(contracts.map(({ text, build }) => ({ text, proofs: build() }))) === catalogDigest;

function requireApproval() {
	if (!approved) throw new Error('Unapproved automatic check catalog revision');
}

export function materialize(templateId: string, parameters: Record<string, string>): TemplateProof {
	requireApproval();
	return buildProof(templateId, parameters);
}

export function matchTemplate(criterion: Criterion): TemplateProof[] {
	if (criterion.kind !== 'automatic') return [];
	requireApproval();
	const matches = contracts.filter(contract => criterion.text.includes(contract.text));
	if (matches.length > 1) throw new Error('[needs_clarification] ambiguous check template');
	return matches[0]?.text === criterion.text ? matches[0].build() : [];
}
