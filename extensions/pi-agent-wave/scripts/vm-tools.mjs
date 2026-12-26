import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { createRequire } from 'node:module';

// Keep the planner and staging dependency tree out of ordinary per-call validation.
const load = createRequire(import.meta.url);

const planLimits = new WeakMap();
function stepList(depth) {
	const ids = Type.Array(text, { minItems: 1 });
	return Type.Array(object({ id: text, goal: text, after: Type.Array(text), criteria: ids, paths: ids, checks: ids,
		fallback: depth > 0 ? stepList(depth - 1) : Type.Array(text, { maxItems: 0 }) }));
}

const object = fields => Type.Object(fields, { additionalProperties: false });
const text = Type.String({ pattern: '\\S' });
const choices = values => Type.String({ enum: values });
const tool = (name, description, fields) => ({ name, description, parameters: object(fields) });

export function toolsFor(policy) {
	const tools = [];
	if (policy.skills === true) tools.push(tool('load_skill', 'Read approved guidance by exact name and key.', { name: Type.String(), key: Type.String() }));
	if (policy.reads > 0) {
		const request = object({ read: text, offset: Type.Integer({ minimum: 0 }) });
		tools.push(tool('read_files', 'Read snapshot slices at zero-based character offsets.', {
			reads: Type.Array(request, { minItems: 1, maxItems: policy.reads }),
		}));
	}
	if (policy.check) tools.push(tool('run_check', 'Run a disposable Python check.', { check: Type.String({ minLength: 1, maxLength: 32768 }) }));
	if (policy.services?.length) tools.push(tool('call_service', 'Send a message to an attached service.', {
		service: choices(policy.services), message: Type.String({ maxLength: 4096 }),
	}));
	if (!policy.readOnly) {
		tools.push(tool('submit_changes', 'Submit final Python source and public answer.', { answer: text, program: text }));
	} else if (policy.node === 'thinker_plan' || policy.node === 'thinker_split') {
		const fields = { id: text, name: text, task: text };
		if (policy.node === 'thinker_plan') fields.ownedPaths = Type.Array(text, { minItems: 1 });
		const adaptive = policy.node === 'thinker_plan' && policy.adaptive;
		if (adaptive) {
			let depth = adaptive.maxDepth;
			for (const task of Object.values(adaptive.byTask ?? {})) depth = Math.max(depth, task.maxDepth);
			if (!Number.isSafeInteger(depth) || depth < 0 || depth > 8) throw new InvalidProposal();
			fields.steps = stepList(depth);
		}
		const plan = tool('submit_plan', 'Submit distinct slices with self-contained worker instructions.', {
			slices: Type.Array(object(fields), { minItems: 1 }),
		});
		if (adaptive) planLimits.set(plan, adaptive);
		tools.push(plan);
	} else if (policy.verdicts?.length) {
		tools.push(tool('submit_review', 'Submit findings without a VERDICT line. Wave appends the verdict.', {
			findings: text, verdict: choices(policy.verdicts),
		}));
	} else tools.push(tool('submit_answer', 'Submit the final public answer.', { answer: text }));
	return tools;
}

class InvalidProposal extends Error {
	constructor(reason = 'schema-policy') {
		super('Invalid VM tool proposal');
		this.reason = reason;
	}
}

export function normalize(tools, call) {
	const selected = tools.find(t => t.name === call?.name);
	if (!selected) throw new InvalidProposal('tool-unavailable');
	if (Object.keys(call).some(key => !['name', 'arguments'].includes(key))) throw new InvalidProposal();
	if (!Value.Check(selected.parameters, call.arguments)) {
		const missing = Value.Errors(selected.parameters, call.arguments).some(error => error.keyword === 'required');
		throw new InvalidProposal(missing ? 'missing-field' : 'schema-policy');
	}
	const args = call.arguments;
	switch (call.name) {
		case 'load_skill': return { skill: args };
		case 'read_files': return args.reads;
		case 'run_check': case 'call_service': case 'submit_changes': return args;
		case 'submit_plan':
			if (new Set(args.slices.map(s => s.id)).size !== args.slices.length) throw new InvalidProposal();
			if (planLimits.has(selected)) {
				try {
					const { validateTree } = load('../lib/adaptive/step-plan-validator.ts');
					const limits = planLimits.get(selected);
					for (const slice of args.slices) validateTree(slice, limits.byTask?.[slice.id] ?? limits);
				} catch { throw new InvalidProposal(); }
			}
			return { answer: JSON.stringify(args), program: '' };
		case 'submit_review':
			if (/^\s*VERDICT:/im.test(args.findings)) throw new InvalidProposal();
			return { answer: `${args.findings.trimEnd()}\nVERDICT: ${args.verdict}`, program: '' };
		case 'submit_answer': return { answer: args.answer, program: '' };
		default: throw new Error('Unknown proposal');
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const { policy, call } = JSON.parse(readFileSync(0, 'utf8'));
	const tools = toolsFor(policy);
	if (call === undefined) console.log(JSON.stringify(tools));
	else {
		try { console.log(JSON.stringify(normalize(tools, call))); }
		catch (error) {
			if (!(error instanceof InvalidProposal)) throw error;
			console.log(JSON.stringify({ rejected: error.reason }));
		}
	}
}
