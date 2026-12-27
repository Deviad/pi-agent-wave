import { runtimeDigest } from '../runtime-results.ts';
import type { PlanAuthority } from './automatic-contract.ts';
import type { AdaptiveBuild } from './build-policy-resolver.ts';
import { deriveRepairPlan, repairAssignment } from './repair-plan.ts';
import { implementationEnvelope, type validatePlan } from './step-plan-validator.ts';

type Dispatch = {
	assignment: string; model: string; policy: AdaptiveBuild; authority: PlanAuthority;
	accepted: ReturnType<typeof validatePlan>; inputs: readonly {name: string; sha256: string}[];
	identity: string; baseDigest: string; repair?: boolean; findings?: string;
	replay?: {directory: string; head: string; attempt: string; elapsedMs: number};
};

function repairFor(input: Dispatch) {
	const {assignment, accepted: {slice,manifest}, authority, policy, inputs, baseDigest} = input;
	const prefix = `${slice.task}\n\nRequired feedback:\n`;
	const findings = input.findings ?? (assignment.startsWith(prefix) ? assignment.slice(prefix.length) : undefined);
	if (!findings?.trim()) throw new Error('[adaptive_plan] missing retained findings');
	// Separate findings must bind the assignment: the bounded page reference or the legacy inline form, never a third text.
	if (input.findings !== undefined && assignment !== repairAssignment(slice,findings) && assignment !== `${prefix}${findings}`)
		throw new Error('[adaptive_plan] repair assignment does not bind the retained findings');
	if (input.replay) throw new Error('[adaptive_plan] repair cannot import a previous edit');
	return deriveRepairPlan({slice,manifest,authority,policy,inputs,baseDigest,assignment,findings});
}

/** A retry can select a different frozen route, never a different base, scope or approval. */
export function automaticEnvelope(input: Dispatch) {
	const {assignment, model, authority, policy, identity, baseDigest, replay} = input;
	const repair = input.repair ? repairFor(input) : undefined;
	const plan = repair?.accepted ?? input.accepted;
	const envelope = implementationEnvelope(plan,policy,model,assignment);
	const binding = runtimeDigest({identity,baseDigest,digest:plan.digest,authority,invalidated:repair?.invalidated});
	return {...envelope, automatic:{version:2, binding, slice:plan.slice.id, recovery:authority.recovery,
		...(replay ? {replay} : {}), ...(repair ? {repair:{recheck:repair.recheck}} : {})}};
}
