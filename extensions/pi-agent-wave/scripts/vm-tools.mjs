import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { createRequire } from 'node:module';
import { RECIPE_LIMIT_DESCRIPTION } from '../lib/implementation-spec/limits-text.mjs';

// Keep the planner and staging dependency tree out of ordinary per-call validation.
const load = createRequire(import.meta.url);

const recipeWithLimits = (recipeSchema, enabled) => enabled ? { ...recipeSchema, description: RECIPE_LIMIT_DESCRIPTION } : { ...recipeSchema };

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
	if (policy?.specRecoveryTurn !== undefined) {
		const turn = policy.specRecoveryTurn;
		if (!turn || typeof turn !== 'object' || Array.isArray(turn) || turn.editMode !== 'capacity-edits'
			|| !Number.isInteger(turn.editCount) || turn.editCount < 1 || turn.editCount > 1024
			|| policy?.implementationSpecVersion !== 1 || policy?.node !== 'thinker_plan' || policy?.adaptive || !policy?.specRecovery) {
			throw new InvalidProposal();
		}
		const n = turn.editCount;
		return [tool('submit_plan', 'Return only the required step detail replacements once: submit_plan(edits=[{id, text}, ...]).', {
			edits: Type.Array(object({ id: Type.Integer({ minimum: 0, maximum: n - 1 }), text: text }), { minItems: n, maxItems: n }),
		})];
	}
	const request = { version: Type.Literal(2), id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }) };
	const inspection = policy.inspectionV2 === true ? request : {};
	if (policy.skills === true) tools.push(tool('load_skill', 'Read approved guidance by exact name and key.', { name: Type.String(), key: Type.String() }));
	if (policy.readInput === true) tools.push(tool('read_input', 'Read an approved input by exact key. Start with a null cursor, then use the returned cursor.', {
		...request,
		key: Type.String(), cursor: Type.Union([Type.String(), Type.Null()]),
		maxBytes: Type.Integer({ minimum: 1, maximum: 8192 }),
	}));
	if (policy.readOutput === true) tools.push(tool('read_output', 'Page retained check output. Start with a null cursor, then use the returned cursor.', {
		...request, handle: Type.String(), stream: choices(['stdout', 'stderr']), cursor: Type.Union([Type.String(), Type.Null()]),
	}));
	if (policy.workspace === true && policy.inspectionV2 === true && policy.readOnly === false) {
		tools.push(tool('workspace_read', 'Read a workspace page at a zero-based character offset and get its digest.', {
			...request, path: text, offset: Type.Integer({ minimum: 0 }),
		}));
		tools.push(tool('workspace_edit', 'Replace exact text in an owned file using its digest. To create, use absent and one empty old string.', {
			...request, path: text, expectedDigest: Type.String({ pattern: '^(absent|[a-f0-9]{64})$' }),
			replacements: Type.Array(object({ old: Type.String(), new: Type.String() }), { minItems: 1 }),
		}));
		if (policy.check === true) tools.push(tool('workspace_run', 'Run argv directly in a disposable workspace copy. Command writes are discarded.', {
			...request, argv: Type.Array(Type.String(), { minItems: 1, maxItems: 256 }), cwd: text,
			timeoutMs: Type.Integer({ minimum: 1, maximum: 20000 }),
		}));
	}
	if (policy.reads > 0) {
		const slice = object({ read: text, offset: Type.Integer({ minimum: 0 }) });
		tools.push(tool('read_files', 'Read snapshot slices at zero-based character offsets.', {
			...inspection, reads: Type.Array(slice, { minItems: 1, maxItems: policy.reads }),
		}));
	}
	if (policy.check) tools.push(tool('run_check', 'Run a disposable Python check.', { ...inspection, check: Type.String({ minLength: 1, maxLength: 32768 }) }));
	if (policy.services?.length) tools.push(tool('call_service', 'Send a message to an attached service.', {
		service: choices(policy.services), message: Type.String({ maxLength: 4096 }),
	}));
	if (!policy.readOnly) {
		tools.push(tool('submit_changes', 'Submit public answer and Python writer program: program runs once in guest and must write each changed owned file to disk (e.g. Path("timer.py").write_text(...)), never bare module definitions.', { answer: text, program: text }));
	} else if (policy.node === 'thinker_plan' || policy.node === 'thinker_split') {
		const fields = { id: text, name: text, task: text };
		if (policy.node === 'thinker_plan') fields.ownedPaths = Type.Array(text, { minItems: 1 });
		const adaptive = policy.node === 'thinker_plan' && policy.adaptive;
		const hasSpecRecovery = policy?.specRecovery !== null && typeof policy?.specRecovery === 'object' && !Array.isArray(policy.specRecovery);
		if (Object.hasOwn(policy, 'implementationSpecVersion')) {
			if (policy.implementationSpecVersion !== 1 || policy.node !== 'thinker_plan' || adaptive) throw new InvalidProposal();
			const { ordinaryFields } = load('../lib/implementation-spec/ordinary.ts');
			const limitsNote = hasSpecRecovery ? ' ' + RECIPE_LIMIT_DESCRIPTION : '';
			const fields = hasSpecRecovery ? {
				...ordinaryFields,
				design: {
					...ordinaryFields.design,
					properties: {
						...ordinaryFields.design.properties,
						recipes: {
							...ordinaryFields.design.properties.recipes,
							items: recipeWithLimits(ordinaryFields.design.properties.recipes.items, hasSpecRecovery),
						},
					},
				},
			} : ordinaryFields;
			tools.push(tool('submit_plan', 'Partition frozen source bytes and design each slice in order.' + limitsNote, fields), tool('request_clarification', 'Block planning for an unresolved product choice.', {
				unitId: text, field: choices(['scope', 'behavior', 'compatibility', 'security', 'cost']),
			}));
			return tools;
		}
		if (adaptive?.version === 2) {
			const ids = Type.Array(text, { minItems: 1 });
			if (Object.hasOwn(adaptive, 'implementationSpecVersion')) {
				if (adaptive.implementationSpecVersion !== 1) throw new InvalidProposal();
				const { designFields } = load('../lib/implementation-spec/contract.ts');
				const limitsNote = hasSpecRecovery ? ' ' + RECIPE_LIMIT_DESCRIPTION : '';
				const fields = hasSpecRecovery ? {
					...designFields,
					units: {
						...designFields.units,
						items: {
							...designFields.units.items,
							properties: {
								...designFields.units.items.properties,
								recipe: recipeWithLimits(designFields.units.items.properties.recipe, hasSpecRecovery),
							},
						},
					},
				} : designFields;
				tools.push(tool('submit_plan', 'Design each sealed unit in order. Never propose executable checks.' + limitsNote, fields),
					tool('request_clarification', 'Block planning for an unresolved product choice.', {
					unitId: text, field: choices(['scope', 'behavior', 'compatibility', 'security', 'cost']),
				}));
				return tools;
			}
			tools.push(tool('submit_plan', 'Assign goals to the sealed proof units in order. Never propose executable checks.', {
				sourceDigest: Type.String({ pattern: '^[a-f0-9]{64}$' }),
				units: Type.Array(object({ id: text, goal: text, paths: ids, after: Type.Array(text), checks: ids }), { minItems: 1 }),
			}));
			return tools;
		}
		if (adaptive) {
			let depth = adaptive.maxDepth;
			for (const task of Object.values(adaptive.byTask ?? {})) depth = Math.max(depth, task.maxDepth);
			if (!Number.isSafeInteger(depth) || depth < 0 || depth > 8) throw new InvalidProposal();
			fields.steps = stepList(depth);
		}
		const markedV1 = adaptive && Object.hasOwn(adaptive, 'implementationSpecVersion');
		if (markedV1 && adaptive.implementationSpecVersion !== 1) throw new InvalidProposal();
		const v1LimitsNote = markedV1 && hasSpecRecovery ? ' ' + RECIPE_LIMIT_DESCRIPTION : '';
		const plan = tool('submit_plan', 'Submit distinct slices with self-contained worker instructions.' + v1LimitsNote, {
			slices: Type.Array(object(fields), { minItems: 1 }),
			...(markedV1 ? { recipes: Type.Array(recipeWithLimits(load('../lib/implementation-spec/contract.ts').recipeSchema, hasSpecRecovery), { minItems: 1 }) } : {}),
		});
		if (markedV1) tools.push(tool('request_clarification', 'Block planning for an unresolved product choice.', {
			unitId: text, field: choices(['scope', 'behavior', 'compatibility', 'security', 'cost']),
		}));
		if (adaptive) planLimits.set(plan, adaptive);
		tools.push(plan);
	} else if (policy.verdicts?.length) {
		if (policy.reviewReport) {
			const rowArray = (arity, description, count) => Type.Array(Type.Array(Type.Any(), { minItems: arity, maxItems: arity }), count ? { minItems: count, maxItems: count, description } : { description });
			tools.push(tool('submit_review', 'Submit marked review as structured report object and verdict. Wave maps the 12 named report keys to the rubric tuple, builds line 1 via JSON.stringify, line 2 REVISION: from attempt binding and line 3 VERDICT: from verdict, then validates with the frozen rubric.', {
				report: Type.Object({
					binding: Type.Array(Type.Any(), { minItems: 7, maxItems: 7, description: 'Exact 7-element Binding array copied verbatim from your prompt Binding line (no newlines in strings).' }),
					scope: text, goal: text, criteria: text,
					claims: rowArray(6, 'Rows [claim,mandatoryBool,STATIC|BEHAVIOR,VERIFIED|REFUTED|UNVERIFIED,SOURCE|EXECUTION|GAP,evidenceOrReason]; UNVERIFIED iff GAP; BEHAVIOR VERIFIED requires EXECUTION; distinct claims; [] for none. All strings single-line with no newlines/tabs/control chars.'),
					areas: rowArray(3, 'Exactly 8 rows A through H in order: [letter,CHECKED|NA,evidenceOrSpecificReason]. All strings single-line, no newlines/tabs/control chars.', 8),
					High: rowArray(7, 'Rows [location,CONFIRMED|SUSPECTED,trigger,impact,evidence,oneLineFix,null-for-CONFIRMED-or-reason-if-SUSPECTED]; distinct location+trigger; strings single-line no newlines/tabs; [] for none.'),
					Medium: rowArray(7, 'Same 7-element severity row format as High; [] for none. Single-line strings, no newlines/tabs.'),
					Low: rowArray(7, 'Same 7-element severity row format as High; [] for none. Single-line strings, no newlines/tabs.'),
					risks: rowArray(4, 'Rows [areaLetter A-H,requiredBool,untestedRisk,reason]; include unexecuted tests; distinct rows; single-line strings no newlines/tabs; [] for none.'),
					complete: Type.Boolean({ description: 'true iff no required=true risk and every mandatory claim is VERIFIED; false otherwise.' }),
					recommendation: choices(['ACCEPT', 'ACCEPT WITH NOTES', 'REVISE', 'REJECT']),
				}, { additionalProperties: false, description: '12 named report fields; every string field and row string must be single-line with no newlines, tabs or control characters. Wave serializes compact JSON itself.' }),
				verdict: choices(policy.verdicts),
			}));
		} else {
			tools.push(tool('submit_review', 'Submit findings without a VERDICT line. Wave appends the verdict.', {
				findings: text, verdict: choices(policy.verdicts),
			}));
		}
	} else tools.push(tool('submit_answer', 'Submit the final public answer.', { answer: text }));
	return tools;
}

const SPEC_CODE = /^SPEC_[A-Z_]+$/;
const SPEC_UNIT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

class InvalidProposal extends Error {
	constructor(reason = 'schema-policy', specCode, unitId, field, extra) {
		super('Invalid VM tool proposal');
		this.reason = reason;
		this.specCode = typeof specCode === 'string' && SPEC_CODE.test(specCode) ? specCode : undefined;
		this.unitId = typeof unitId === 'string' && SPEC_UNIT_ID.test(unitId) ? unitId : undefined;
		this.field = reason === 'review-report' && typeof field === 'string' ? field : undefined;
		if (extra && typeof extra === 'object') {
			if (Array.isArray(extra.issues) && extra.issues.length) {
				const { validateSpecIssue } = load('../lib/implementation-spec/limits.ts');
				const clean = extra.issues.slice(0, 8).map(validateSpecIssue).filter(Boolean);
				if (clean.length) this.issues = clean;
			}
			if (Number.isSafeInteger(extra.omitted) && extra.omitted >= 0 && extra.omitted <= 1000000) this.omitted = extra.omitted;
			if (extra.draft && typeof extra.draft === 'object') this.draft = extra.draft;
		}
	}
}

function tryMeasureSpec(args, selected, policy) {
	try {
		const { measureSpecProposal } = load('../lib/implementation-spec/capacity.ts');
		const m = measureSpecProposal(args, { parameters: selected.parameters, policy, ledger: policy.adaptive?.ledger });
		if (m.kind === 'capacity') throw new InvalidProposal('schema-policy', 'SPEC_CAPACITY', m.unitId, undefined, { issues: m.issues, omitted: m.omitted, draft: m.draft });
		if (m.kind === 'capacity-blocked') {
			const error = specFailure(m.specCode, m.unitId, 'SPEC_REFERENCE_INVALID');
			error.issues = m.issues.slice(0, 8);
			error.omitted = m.omitted;
			throw error;
		}
		if (m.kind === 'semantic') throw specFailure(m.specCode, m.unitId, 'SPEC_REFERENCE_INVALID');
	} catch (error) {
		if (error instanceof InvalidProposal) throw error;
		throw specFailure(error?.message, undefined, 'SPEC_REFERENCE_INVALID');
	}
}

function specFailure(code, unitId, fallback) {
	return new InvalidProposal('schema-policy', typeof code === 'string' && SPEC_CODE.test(code) ? code : fallback, unitId);
}

export function normalize(tools, call, policy) {
	const selected = tools.find(t => t.name === call?.name);
	if (!selected) throw new InvalidProposal('tool-unavailable');
	if (Object.keys(call).some(key => !['name', 'arguments'].includes(key))) throw new InvalidProposal();
	if (!Value.Check(selected.parameters, call.arguments)) {
		if (call?.name === 'submit_plan' && policy?.specRecovery) tryMeasureSpec(call.arguments, selected, policy);
		const missing = Value.Errors(selected.parameters, call.arguments).some(error => error.keyword === 'required');
		throw new InvalidProposal(missing ? 'missing-field' : 'schema-policy');
	}
	const args = call.arguments;
	if (policy?.specRecoveryTurn && call.name === 'submit_plan') {
		return { answer: JSON.stringify({ edits: args.edits }), program: '' };
	}
	switch (call.name) {
		case 'load_skill': return { skill: args };
		case 'read_input': return { readInput: args };
		case 'read_output': return { readOutput: args };
		case 'workspace_read': return { workspaceRead: args };
		case 'workspace_edit': return { workspaceEdit: args };
		case 'workspace_run': return { workspaceRun: args };
		case 'read_files': return args.version === 2 ? { readFiles: args } : args.reads;
		case 'run_check': return args.version === 2 ? { runCheck: args } : args;
		case 'call_service': case 'submit_changes': return args;
		case 'request_clarification': return { answer: JSON.stringify({ unresolved: args }), program: '' };
		case 'submit_plan': {
			if (policy?.specRecovery) tryMeasureSpec(args, selected, policy);
			if (args.design && typeof policy?.specificationSource === 'string') {
				try {
					const { compileSlices } = load('../lib/implementation-spec/ordinary.ts');
					compileSlices({ mode: 'projection', source: policy.specificationSource, baseline: '0'.repeat(64),
						candidateId: 'broker-precheck', slices: args.slices }, args.design);
				} catch (error) {
					throw specFailure(error?.message, undefined, 'SPEC_FIELD_MISSING');
				}
			}
			if (policy?.adaptive?.version === 2 && policy.adaptive.implementationSpecVersion === 1 && args.units) {
				if (!Array.isArray(args.units)) throw specFailure('SPEC_FIELD_MISSING');
				if (policy.adaptive.ledger && policy.adaptive.policy) {
					try {
						const { compileSpecifications } = load('../lib/implementation-spec/compile.ts');
						const result = compileSpecifications(policy.adaptive.ledger, args, policy.adaptive.policy);
						if (!result.ok) {
							const first = result.issues[0];
							throw specFailure(first.code, first.unitId, 'SPEC_REFERENCE_INVALID');
						}
					} catch (error) {
						if (error instanceof InvalidProposal) throw error;
						throw specFailure(error?.message, undefined, 'SPEC_REFERENCE_INVALID');
					}
				} else {
					const { decodeRecipe } = load('../lib/implementation-spec/contract.ts');
					try {
						for (const unit of args.units) if (decodeRecipe(unit.recipe).unitId !== unit.id) throw new Error('SPEC_REFERENCE_INVALID');
					} catch (error) { throw specFailure(error?.message, undefined, 'SPEC_REFERENCE_INVALID'); }
				}
				if (new Set(args.units.map(unit => unit.id)).size !== args.units.length) throw specFailure('SPEC_REFERENCE_INVALID');
				return { answer: JSON.stringify(args), program: '' };
			}
			if (args.units) {
				if (!args.units.every(unit => unit && typeof unit === 'object' && typeof unit.id === 'string')) throw new InvalidProposal('schema-policy', 'SPEC_FIELD_MISSING');
				return { answer: JSON.stringify(args), program: '' };
			}
			if (!Array.isArray(args.slices)) throw new InvalidProposal('schema-policy', 'SPEC_FIELD_MISSING');
			const assignments = args.slices;
			if (new Set(assignments.map(item => item.id)).size !== assignments.length) throw new InvalidProposal();
			if (planLimits.has(selected)) {
				try {
					const { validateTree } = load('../lib/adaptive/step-plan-validator.ts');
					const limits = planLimits.get(selected);
					if (args.recipes) {
						const { decodeRecipe } = load('../lib/implementation-spec/contract.ts');
						const ids = args.slices.flatMap(s => (s.steps ?? []).flatMap(step => step.criteria));
						if (ids.length !== args.recipes.length || args.recipes.some((r,i) => decodeRecipe(r).unitId !== ids[i])) throw new InvalidProposal();
					}
					for (const slice of args.slices) validateTree(slice, limits.byTask?.[slice.id] ?? limits);
				} catch (error) {
					throw specFailure(error?.message, undefined, 'SPEC_REFERENCE_INVALID');
				}
			}
			return { answer: JSON.stringify(args), program: '' };
		}
		case 'submit_review': {
			if (policy?.reviewReport) {
				const r = args.report;
				const tuple = [r.binding, r.scope, r.goal, r.criteria, r.claims, r.areas, r.High, r.Medium, r.Low, r.risks, r.complete, r.recommendation];
				const answer = `${JSON.stringify(tuple)}\nREVISION: ${policy.reviewReport.revision}\nVERDICT: ${args.verdict}`;
				try {
					const { validateReview, reviewReportField } = load('../lib/adversarial-review.ts');
					try {
						validateReview(Buffer.from(answer, 'utf8'), { binding: policy.reviewReport.binding, revision: policy.reviewReport.revision });
					} catch (error) {
						throw new InvalidProposal('review-report', undefined, undefined, reviewReportField(error));
					}
				} catch (error) {
					if (error instanceof InvalidProposal) throw error;
					throw new InvalidProposal('review-report');
				}
				return { answer, program: '' };
			}
			const answer = `${args.findings.trimEnd()}\nVERDICT: ${args.verdict}`;
			if (/^\s*VERDICT:/im.test(args.findings)) throw new InvalidProposal();
			return { answer, program: '' };
		}
		case 'submit_answer': return { answer: args.answer, program: '' };
		default: throw new Error('Unknown proposal');
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const { policy, call } = JSON.parse(readFileSync(0, 'utf8'));
	const tools = toolsFor(policy);
	if (call === undefined) console.log(JSON.stringify(tools));
	else {
		try { console.log(JSON.stringify(normalize(tools, call, policy))); }
		catch (error) {
			if (!(error instanceof InvalidProposal)) throw error;
			const safeField = error.reason === 'review-report' && typeof error.field === 'string'
				? load('../lib/adversarial-review.ts').REVIEW_REPORT_FIELDS.find(f => f === error.field) : undefined;
			console.log(JSON.stringify(error.specCode
				? { rejected: 'schema-policy', specCode: error.specCode, ...(error.unitId ? { unitId: error.unitId } : {}),
					...(error.issues ? { issues: error.issues, omitted: error.omitted ?? 0 } : {}),
					...(error.specCode === 'SPEC_CAPACITY' && error.draft ? { draft: error.draft } : {}) }
				: { rejected: error.reason, ...(safeField ? { field: safeField } : {}) }));
		}
	}
}
