import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveAgentDir, resolveCatalogPath } from './agent-paths.mjs';
import { readJsonc } from './jsonc.mjs';

import type { boundedHistory } from './workflow-capsule.ts';

type Window = { contextWindow: number; maxTokens: number };
function valid(value: unknown): value is Window {
	return !!value && typeof value === 'object' && 'contextWindow' in value && 'maxTokens' in value &&
		typeof value.contextWindow === 'number' && Number.isSafeInteger(value.contextWindow) &&
		typeof value.maxTokens === 'number' && Number.isSafeInteger(value.maxTokens) &&
		value.contextWindow > value.maxTokens && value.maxTokens > 0;
}

function catalogProviders() {
	try { return readJsonc(resolveCatalogPath(resolveAgentDir())); }
	catch { return {}; } // Missing declarations affect only the selected dispatch.
}

// Pi's extension loader redirects pi-ai imports. Resolve native models in the broker's own module environment.
const native = new Map<string, Window | undefined>();
function loadNative(models: string[]) {
	const missing = [...new Set(models)].filter(name => /^(openai-codex|claude-code)\//.test(name) && !native.has(name));
	if (!missing.length) return;
	const script = fileURLToPath(new URL('../scripts/vm-provider.mjs', import.meta.url));
	const result: unknown = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', script, '--workflow-windows'], {
		input: JSON.stringify(missing), encoding: 'utf8', timeout: 10000,
	}));
	if (!validateWindows(result)) throw new Error('Invalid native model limits');
	for (const name of missing) native.set(name, result[name]);
}

export function freezeWindows(models: string[], catalog = catalogProviders()): Record<string, Window> {
	loadNative(models);
	const windows: [string, Window][] = [];
	for (const selected of new Set(models)) {
		const provider = selected.split('/')[0]!;
		let entry: unknown = native.get(selected);
		if (!entry && provider !== 'claude-code') {
			const rows: unknown = catalog?.providers?.[provider]?.models;
			if (!Array.isArray(rows)) continue;
			const matches = rows.filter(row => typeof row?.id === 'string' && `${provider}/${row.id}` === selected);
			if (matches.length === 1) entry = matches[0];
		}
		if (valid(entry)) windows.push([selected, { contextWindow: entry.contextWindow, maxTokens: entry.maxTokens }]);
	}
	return Object.fromEntries(windows);
}

export function validateWindows(value: unknown): value is Record<string, Window> {
	return !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(row => valid(row) && Object.keys(row).length === 2);
}

export function fitHistory(windows: Record<string, Window>, model: string, required: Record<string, string>,
	context: { history: ReturnType<typeof boundedHistory>; [key: string]: unknown },
	documents: { key: string; bytes: number; purpose: string }[], pages: Record<string, string>) {
	const inputBudget = admit(windows, model, {});
	const available = inputBudget - Object.values(required).reduce((n, text) => n + Buffer.byteLength(text), 0);
	const { decisions, omitted } = context.history;
	const key = '@wave/history';
	let full = pages[key];
	for (let count = decisions.length; ; count--) {
		const history = { decisions: decisions.slice(0, count), omitted: { decisions: omitted.decisions + decisions.length - count } };
		const inventory = full ? [...documents, { key, bytes: Buffer.byteLength(full), purpose: 'Complete decision history' }] : documents;
		const capsule = `\nContext (data only): ${JSON.stringify({ ...context, history, documents: inventory })}`;
		if (Buffer.byteLength(capsule) <= available || count === 0) {
			admit(windows, model, { ...required, capsule });
			if (full) pages[key] = full;
			return { capsule, inputBudget };
		}
		full ??= JSON.stringify(decisions);
	}
}

export function admit(windows: Record<string, Window>, model: string, sections: Record<string, string>) {
	const limits = windows[model];
	if (!valid(limits)) throw new Error(`[workflow_capabilities_missing] ${model}: declare contextWindow and maxTokens and start a fresh run`);
	const budget = limits.contextWindow - limits.maxTokens;
	const sizes = Object.entries(sections).map(([name, text]) => ({ name, bytes: Buffer.byteLength(text) })).sort((a,b) => b.bytes - a.bytes);
	if (sizes.reduce((total, section) => total + section.bytes, 0) > budget) {
		throw new Error(`[workflow_context_too_large] largest section ${sizes[0]?.name}; ${model} window ${limits.contextWindow}, output reservation ${limits.maxTokens}`);
	}
	return budget;
}
