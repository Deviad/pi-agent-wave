import { validateWindows } from './workflow-window.ts';
import { validateSkills } from './workflow-skills.ts';
import type { GraphKind } from '../types.ts';

export function eligible(graph: GraphKind, independent: boolean): boolean {
	return !independent && (graph === 'build' || graph === 'research' || graph === 'operations');
}

export function readWorkflow(definition: unknown) {
	if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new Error('Invalid graph definition');
	if (!('autonomousWorkflow' in definition)) return undefined;
	const value = definition.autonomousWorkflow;
	if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 ||
		!('skills' in value) || !Array.isArray(value.skills) ||
		!('windows' in value) || !validateWindows(value.windows) || Object.keys(value).length !== 3 || 'review' in definition) {
		throw new Error('[dispatch_precondition] Invalid or unsupported autonomousWorkflow definition');
	}
	return { version: 1, windows: value.windows, skills: validateSkills(value.skills) } as const;
}
