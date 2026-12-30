import { Type } from 'typebox';
import { Value } from 'typebox/value';
const positiveInt = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const callPolicySchema = Type.Object({
	version: Type.Literal(1),
	normalMaxMs: positiveInt,
	finalMaxMs: positiveInt,
	minUsefulMs: positiveInt,
	reapMaxMs: positiveInt,
	finishReserveMs: positiveInt,
	maxFinalCalls: Type.Literal(1),
}, { additionalProperties: false });


const strict = { additionalProperties: false };
export const automaticSchema = Type.Union([
	Type.Object({ version: Type.Literal(2), mode: Type.Union([Type.Literal('auto'), Type.Literal('required')]),
		recovery: Type.Optional(Type.Union([Type.Literal('off'), Type.Literal('reverify')])),
		callPolicy: Type.Optional(callPolicySchema) }, strict),
	Type.Object({ version: Type.Literal(2), mode: Type.Literal('off'), recovery: Type.Optional(Type.Literal('off')) }, strict),
]);

type Context = {
	graph: string; repository: boolean; projection: boolean; review: boolean; supported: boolean;
	offline: boolean; services: boolean; readable: boolean; enabled: boolean; recovery: boolean;
};

function exclusion(context: Context) {
	if (context.graph !== 'build') return 'not-build';
	if (context.review) return 'independent-review';
	if (!context.repository) return 'not-repository';
	if (!context.projection) return 'branch';
	if (!context.offline) return 'network';
	if (context.services) return 'services';
	if (context.readable) return 'model-readable';
	if (!context.supported) return 'unsupported-adapter';
	if (!context.enabled) return 'rollout-disabled';
	return undefined;
}

/** Called only at initialization. Never feed an old graph definition back through this resolver. */
export function resolveMode(request: unknown, context: Context) {
	if (request && typeof request === 'object' && 'version' in request && request.version === 1 && 'enabled' in request && typeof request.enabled === 'boolean') {
		// The v1 resolver remains responsible for its exact schema and eligible contexts.
		return { version: 1, requestedMode: 'v1', effectiveMode: request.enabled ? 'v1' : 'ordinary',
			reason: request.enabled ? 'manual' : 'opt-out', recovery: false } as const;
	}
	if (request !== undefined && !Value.Check(automaticSchema, request)) throw new Error('[adaptive_build] invalid policy');
	const requestedMode = request?.mode ?? 'auto';
	const reason = requestedMode === 'off' ? 'opt-out' : exclusion(context);
	if (reason && requestedMode === 'required') throw new Error(`[adaptive_build] required mode unavailable: ${reason}`);
	return { version: 2, requestedMode, effectiveMode: reason ? 'ordinary' : 'auto', reason: reason ?? 'compatible',
		recovery: !reason && context.recovery && request?.recovery !== 'off' } as const;
}
export type ModeDecision = ReturnType<typeof resolveMode>;
