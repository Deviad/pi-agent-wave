import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import { guestPathSupported } from '../runtime-staging.ts';
import type { TemplateProof } from './automatic-contract.ts';

export const novelSchema = Type.Object({
	path: Type.String({ maxLength: 256, pattern: '\\.json$' }),
	property: Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_-]{0,63}$' }),
	equals: Type.Union([Type.Null(), Type.Boolean(), Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
		Type.String({ pattern: '^[ -~]*$', maxLength: 256 })]),
}, { additionalProperties: false });

export const targetBytes = 65536;

// Rendering is not authority. Only the reviewed, bound instance can enter preparation.
export function renderNovel(proposal: Static<typeof novelSchema>): TemplateProof {
	if (!Value.Check(novelSchema, proposal) || !guestPathSupported(proposal.path)) throw new Error('Invalid novel check proposal');
	const { path, property, equals } = proposal;
	const value = JSON.stringify(equals);
	const control = (scalar: typeof equals) => ({ [path]: JSON.stringify({ [property]: scalar }) });
	// Only hex digits enter Python source; decode the operands as JSON data in the guest.
	const data = Buffer.from(JSON.stringify([path, property, equals])).toString('hex');
	return {
		templateId: 'json-property', version: '1', parameters: { path, property, equals: value }, paths: [path],
		kind: 'lasting', expectedExit: 0, assertions: [{ key: 'property', equals: value }],
		controls: { good: control(equals), bad: control(equals === null ? false : null) },
		fixture: `import sys
sys.path = [p for p in sys.path if p.startswith('/usr/')]
import json

def unique(items):
    if len(dict(items)) != len(items):
        raise ValueError('duplicate key')
    return dict(items)

def invalid(value):
    raise ValueError('invalid JSON')

path, key, expected = json.loads(bytes.fromhex('${data}'))
with open(path, 'rb') as stream:
    raw = stream.read(${targetBytes + 1})
if len(raw) > ${targetBytes}:
    raise ValueError('oversized JSON')
obj = json.loads(raw.decode('utf-8'), object_pairs_hook=unique, parse_constant=invalid)
if not isinstance(obj, dict) or key not in obj or type(obj[key]) is not type(expected) or obj[key] != expected:
    print(json.dumps({'failure':'property'}))
    sys.exit(2)
print(json.dumps({'setup':'ok', 'property':json.dumps(obj[key])}))
`,
	};
}
