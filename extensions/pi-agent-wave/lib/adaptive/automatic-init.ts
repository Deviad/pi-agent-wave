import { execFileSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { RunInitializationOptions, RunInput } from '../../types.ts';
import { resolveAgentDir, resolveVmImages } from '../agent-paths.mjs';
import { selectedPin } from '../vm-selection.mjs';
import { parseRunInputs } from '../run-inputs.ts';
import { RuntimeContentStore } from '../runtime-content.ts';
import { runtimeDigest } from '../runtime-results.ts';
import { freezeBuildTree } from '../build-worktree.ts';
import { freezeAdaptiveBuild } from './build-policy-resolver.ts';
import { resolveMode, type ModeDecision } from './automatic-mode.ts';
import { prepare, preview, requireValid, type PreparationRequest } from './preparation.ts';
import type { Criterion, PlanAuthority } from './automatic-contract.ts';
import { compilePlan } from './plan-compiler.ts';

import { indexObligations, type Obligation } from '../implementation-spec/obligations.ts';
import { catalogObligations } from '../implementation-spec/catalog-obligations.ts';

export type FrozenAutomatic = {
	implementationSpecVersion?: 1; obligations?: readonly Obligation[];
	id: string; authority: PlanAuthority; criteria: Criterion[]; pending: Criterion[]; receipts: string[];
	catalogDigest: string; environmentDigest: string; revision: string; policyDigest: string;
};
export type AutomaticDecision = { mode: ModeDecision; sealed?: FrozenAutomatic };
export type InitContext = {
	dbPath: string; root: string | null; graph: string; options: RunInitializationOptions;
	chain: string[]; windows: PlanAuthority['windows']; task: string; story: string; inputs: RunInput[]; policyDigest: string;
};

export class PreparationError extends Error {
	readonly result: { status: string; id: string; reason: string };
	constructor(result: {status: string; id: string; reason: string}) {
		super(`[${result.status}] ${result.reason} (preparation ${result.id})`);
		this.result = result;
	}
}

// A mention is not a selection. Consume the entire request, including all qualifiers.
function documentScope(task: string) {
	const request = task.trim().replace(/^implement[ \t]+/i, '').replace(/\.$/, '');
	const parts = request.split(/[ \t]+from[ \t]+/i);
	const tokens = (part: string) => part.split(/(?:[ \t]*,[ \t]*|[ \t]+(?:and[ \t]+)?)/i);
	const files = tokens(parts.at(-1)!);
	const ids = parts.length === 2 ? tokens(parts[0]!) : [];
	const names: string[] = [], qualified: string[] = [];
	const invalid = () => new Error('Specify scope as e.g. Implement contract.md US-001, US-002. List IDs explicitly; do not use ranges or exclusions.');
	if (parts.length > 2 || /[\r\n]/.test(request)) throw invalid();
	for (const token of files) {
		const match = /^([^#]+\.md)(?:#(us-\d+))?$/i.exec(token);
		if (match) {
			if (!names.includes(match[1])) names.push(match[1]);
			else if (!match[2]) throw invalid();
			if (match[2]) qualified.push(token);
		} else if (parts.length === 1 && names.length) ids.push(token);
		else throw invalid();
	}
	if (!names.length || names.length > 8) throw invalid();
	if (qualified.length) {
		if (ids.length || qualified.length !== files.length) throw invalid();
		return {names, selection: qualified};
	}
	if (!ids.length) return {names};
	if (names.length !== 1 || ids.some(id => !/^us-\d+$/i.test(id))) throw invalid();
	return {names, selection: ids};
}

// Read only explicitly named Git blobs. Never follow links, read a dirty checkout or expand PRD text as filenames.
function documents(root: string, revision: string, task: string) {
	if (!/\.md\b/i.test(task)) return {documents:[{name:'story', text:task}]};
	const {names, selection} = documentScope(task);
	let remaining = 512 * 1024;
	const documents = names.map(name => {
		if (name.split('/').some(part => !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(part))) throw new Error('Use repository-relative Markdown paths');
		const git = (...args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], {cwd:root, timeout:10000, maxBuffer:remaining,
			stdio:'pipe', env:{PATH:process.env.PATH, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1', GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:''}});
		const entry = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(git('ls-tree', revision, '--', name).toString());
		if (!entry) throw new Error(`Missing committed Markdown file ${name}`);
		const bytes = git('cat-file','blob',entry[1]!);
		if (!isUtf8(bytes) || bytes.includes(0)) throw new Error('Select UTF-8 Markdown');
		remaining -= bytes.length;
		return {name, text:bytes.toString()};
	});
	return {documents, selection};
}

export function environmentDigest(pin?: string) {
	return runtimeDigest({ network:'offline', images:resolveVmImages(), pin, runner:'python-vm-v1' });
}

export function sealedLedger(sealed: FrozenAutomatic) {
	if (!Object.hasOwn(sealed, 'implementationSpecVersion') && !Object.hasOwn(sealed, 'obligations')) return;
	if (sealed.implementationSpecVersion !== 1 || !Array.isArray(sealed.obligations)) throw new Error('SPEC_BINDING_STALE');
	return indexObligations(sealed.authority, sealed.criteria, sealed.obligations);
}

export function proposalFor(sealed: FrozenAutomatic) {
	const { authority, criteria } = sealed;
	const ledger = sealedLedger(sealed);
	return {...(ledger ? { implementationSpecVersion: ledger.implementationSpecVersion, obligations: ledger.obligations } : {}), sourceDigest:authority.sourceDigest, units:authority.units.map(({id,criterionId,paths,after,checkId,kind}) => ({
		id, paths, after, checks:[checkId], goal: ledger
			? ledger.obligations.filter(o => o.unitId === id).flatMap(o => o.artifacts).map(a => `${a.action} ${a.path}: ${a.symbol}`).join('; ')
			: `${kind === 'transitional' ? 'RED' : 'GREEN'}: ${criteria.find(c => c.id === criterionId)!.text}`,
	}))};
}

export function validateAuthority(sealed: FrozenAutomatic) {
	requireValid(sealed.id, sealed.receipts, resolveAgentDir(), Date.now());
	if (sealed.authority.recovery && process.env.PI_WAVE_ADAPTIVE_RECOVERY !== '1') throw new Error('[approval_required] Recovery permission withdrawn');
}

const profile = Type.Union([Type.Literal('narrow'), Type.Literal('cohesive')]);
const profiles = Type.Object({
	byModel: Type.Optional(Type.Record(Type.String(), profile)),
	byTask: Type.Optional(Type.Record(Type.String(), profile)),
}, { additionalProperties: false });

// A trusted operator may opt a route into grouping, never raise its resource limits.
// v1 task overrides replace model values, so intersect them before passing to the resolver.
function automaticPolicy(chain: string[]) {
	const raw = process.env.PI_WAVE_ADAPTIVE_PROFILES ?? '{}';
	let config: unknown;
	try { config = JSON.parse(raw); }
	catch { throw new Error('[adaptive_build] invalid PI_WAVE_ADAPTIVE_PROFILES JSON'); }
	if (!Value.Check(profiles, config)) throw new Error('[adaptive_build] invalid PI_WAVE_ADAPTIVE_PROFILES');
	const models = new Map(Object.entries(config.byModel ?? {}));
	const byModel = Object.fromEntries(chain.map(model => [model, { profile: models.get(model) ?? 'narrow' }]));
	const cohesive = chain.every(model => models.get(model) === 'cohesive');
	const byTask = Object.fromEntries(Object.entries(config.byTask ?? {}).map(([id, value]) =>
		[id, {profile: cohesive ? value : 'narrow'}]));
	return {version: 1, enabled: true, byModel, byTask};
}

export function initializeAutomatic(context: InitContext, persist: boolean) {
	const {root, graph, options, inputs, chain, windows, dbPath, task, story, policyDigest} = context;
	const repository = Boolean(root && existsSync(join(root, '.git')));
	const offline = (process.env.PI_WAVE_VM_NETWORK ?? 'offline') === 'offline';
	const projection = options.workspaceModel !== 'branch';
	const supported = chain.length > 0 && chain.every(name => /^[^/\s]+\/\S+$/.test(name));
	const rollout = process.env.PI_WAVE_AUTOMATIC_BUILD ?? '1';
	if (graph === 'build' && repository && !options.reviewPaths && rollout !== '0' && rollout !== '1') {
		throw new Error('[adaptive_build] PI_WAVE_AUTOMATIC_BUILD must be 0 or 1');
	}
	const mode = resolveMode(options.adaptiveBuild, {graph, repository, offline, projection, supported,
		review:!!options.reviewPaths, services:!!options.hostServices?.length, readable:inputs.some(i => i.modelReadable),
		enabled:rollout === '1', recovery:process.env.PI_WAVE_ADAPTIVE_RECOVERY === '1'});
	const decision: AutomaticDecision = { mode };
	const scope = graph === 'build' && !options.reviewPaths && repository && projection && offline;
	const v2CallPolicy = options.adaptiveBuild && typeof options.adaptiveBuild === 'object' && 'callPolicy' in options.adaptiveBuild
		? { callPolicy: options.adaptiveBuild.callPolicy } : {};
	const adaptiveBuild = freezeAdaptiveBuild(mode.version === 1 ? options.adaptiveBuild : mode.effectiveMode === 'auto' ?
		{ ...automaticPolicy(chain), ...v2CallPolicy } : undefined, scope, chain, windows);
	if (mode.effectiveMode !== 'auto') return {decision,adaptiveBuild,inputs};
	if (!root || !adaptiveBuild) throw new Error('[adaptive_build] missing repository or policy');
	const {revision} = freezeBuildTree(dbPath,'preparation',root);
	const policyBinding = runtimeDigest({story,task,policyDigest,limits:adaptiveBuild.digest,mode});
	const base = {root,revision,windows,policyDigest:policyBinding,environmentDigest:environmentDigest(selectedPin(root)),
		inputsDigest:runtimeDigest(inputs),recovery:mode.recovery};
	let request: PreparationRequest;
	try { request = {...base,...documents(root,revision,task)}; }
	catch (error) {
		throw new PreparationError({status:'needs_clarification', id:runtimeDigest(base),reason:error instanceof Error && !('stderr' in error) ? error.message : 'Choose smaller, committed UTF-8 sources'});
	}
	const result = (persist ? prepare : preview)(request,resolveAgentDir(),Date.now());
	if (result.status !== 'ready') throw new PreparationError(result);
	const {fixtures, status, ...proof} = result;
	const sealed = {...proof, revision, environmentDigest:base.environmentDigest,policyDigest:policyBinding};
	decision.sealed = sealed;
	if (options.implementationSpec !== false && scope) {
		const obligations = catalogObligations(sealed.authority);
		if (obligations) {
			decision.sealed = { ...sealed, implementationSpecVersion: 1, obligations: structuredClone(obligations) };
			sealedLedger(decision.sealed);
		}
	}
	for (const unit of decision.sealed.authority.units) {
		const criterion = sealed.criteria.find(c => c.id === unit.criterionId)!;
		if (criterion.after.some(key => sealed.pending.some(c => c.id === key))) throw new Error(`[approval_required] pending prerequisite for ${criterion.id}`);
	}
	compilePlan(sealed.authority, proposalFor(sealed), adaptiveBuild, sealed.criteria);
	if (inputs.reduce((n,i) => n+i.bytes,0) + fixtures.reduce((n,item) => n+Buffer.byteLength(item.content),0) > 256*1024) {
		throw new Error('[capacity_exceeded] VM inputs exceed 256 KiB; select a smaller scope');
	}
	const content = new RuntimeContentStore(dbPath);
	const generated = fixtures.map(({name,content:source}) => {
		const bytes = Buffer.from(source);
		const ref = persist ? content.retain(bytes) : {bytes:bytes.length,sha256:sealed.authority.units.find(u => u.check.fixture === name)!.check.digest};
		return {name,...ref,sourcePath:content.path(ref)};
	});
	return {decision, adaptiveBuild, inputs:parseRunInputs([...inputs,...generated])};
}
