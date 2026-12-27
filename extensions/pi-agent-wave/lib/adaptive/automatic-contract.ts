import type { validatePlan } from './step-plan-validator.ts';

export type Criterion = {
	id: string; storyId: string; title: string; text: string; document: string; digest: string;
	start: number; end: number; after: string[]; kind: 'automatic' | 'manual' | 'live';
};
export type StoryIndex = { criteria: Criterion[]; digest: string };
export type CompiledSlice = ReturnType<typeof validatePlan>['slice'];
export type CompiledManifest = ReturnType<typeof validatePlan>['manifest'];
export type ApprovedCheck = CompiledManifest['checks'][string];
export type TemplateProof = Pick<ApprovedCheck, 'expectedExit' | 'assertions'> & {
	templateId: string; version: string; parameters: Record<string, string>; paths: string[];
	kind: 'transitional' | 'lasting'; fixture: string;
	controls: { good: Record<string, string>; bad: Record<string, string> };
};
export type ProofUnit = {
	id: string; criterionId: string; storyId: string; paths: string[]; after: string[];
	kind: 'transitional' | 'lasting'; checkId: string; check: ApprovedCheck;
};
export type PlanAuthority = {
	sourceDigest: string; units: ProofUnit[]; recovery: boolean;
	windows: Record<string, { contextWindow: number; maxTokens: number }>;
};
export type CompiledPlan = { slices: CompiledSlice[]; manifests: Record<string, CompiledManifest>; digest: string };
