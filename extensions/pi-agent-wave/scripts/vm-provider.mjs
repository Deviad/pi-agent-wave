import { readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { streamSimple as streamCompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import registerClaude from '../claude-code-auth.ts';
import { toolsFor } from './vm-tools.mjs';

import { resolveAgentDir, resolveCatalogPath } from '../lib/agent-paths.mjs';
import { readJsonc } from '../lib/jsonc.mjs';

// Only model capabilities cross into the broker. Never forward provider URLs, headers or keys.
export function codexCatalogEntry(selected, catalog, provider = openaiCodexProvider()) {
	const native = provider.getModels();
	if (native.some(m => `${m.provider}/${m.id}` === selected)) return null;
	const source = catalog ?? readJsonc(resolveCatalogPath(resolveAgentDir()));
	const config = source.providers?.[provider.id];
	const matches = config?.models?.filter(m => `${provider.id}/${m.id}` === selected) ?? [];
	if (matches.length !== 1) throw new Error('Unsupported or ambiguous VM provider model');
	const { id, name = id, api = config.api ?? native[0]?.api, contextWindow, maxTokens, reasoning = true } = matches[0];
	if (!native.some(m => m.api === api) || typeof id !== 'string' || !id || typeof name !== 'string' ||
		typeof reasoning !== 'boolean' || !Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxTokens) ||
		maxTokens <= 0 || contextWindow < maxTokens) throw new Error('Invalid Codex model capabilities');
	return { id, name, api, contextWindow, maxTokens, reasoning };
}

function catalogBinding(selected, catalog) {
	const provider = selected.split('/', 1)[0];
	const source = catalog ?? readJsonc(resolveCatalogPath(resolveAgentDir()));
	const config = source.providers?.[provider];
	const matches = config?.models?.filter(m => `${provider}/${m.id}` === selected) ?? [];
	if (matches.length > 1) throw new Error('Ambiguous VM provider model');
	const entry = matches[0];
	if ((entry?.api ?? config?.api) !== 'openai-completions') return null;
	if (!entry?.id || typeof entry.id !== 'string' || config.headers || entry.headers || config.authHeader === false) {
		throw new Error('Unsupported VM catalog configuration');
	}
	const url = new URL(entry.baseUrl ?? config.baseUrl);
	const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
	if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
		throw new Error('Invalid VM provider endpoint');
	}
	const { id, name = id, reasoning = false, input = ['text'], contextWindow = 128000, maxTokens = 16384,
		cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, thinkingLevelMap } = entry;
	const model = { provider, id, name, api: 'openai-completions', baseUrl: url.href.replace(/\/$/, ''), reasoning,
		input, contextWindow, maxTokens, cost, thinkingLevelMap, compat: { ...config.compat, ...entry.compat } };
	return { model, stream: streamCompletions };
}

export function route(selected, catalog) {
	if (selected.startsWith('openai-codex/')) {
		const provider = openaiCodexProvider();
		const entry = codexCatalogEntry(selected, catalog, provider);
		const model = entry ? {
			...entry, provider: provider.id, baseUrl: provider.baseUrl, input: ['text'],
			thinkingLevelMap: entry.reasoning ? { xhigh: 'xhigh' } : undefined,
			// No subscription prices supplied by the catalog.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		} : provider.getModels().find(m => `${m.provider}/${m.id}` === selected);
		if (model) {
			// Avoid the SDK's default `none` for Codex reasoning models.
			const selectedModel = model.reasoning
				? { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, off: 'low' } }
				: model;
			return { model: selectedModel, stream: provider.streamSimple.bind(provider) };
		}
	} else if (selected.startsWith('claude-code/')) {
		let binding;
		registerClaude({ registerCommand() {}, registerProvider(provider, spec) {
			const entry = spec.models.find(m => `${provider}/${m.id}` === selected);
			if (entry) binding = { model: { ...entry, provider, api: spec.api, baseUrl: spec.baseUrl }, stream: spec.streamSimple };
		} });
		if (binding) return binding;
	} else {
		const binding = catalogBinding(selected, catalog);
		if (binding) return binding;
	}
	throw new Error('Unsupported VM provider model');
}

export async function propose(binding, systemPrompt, content, apiKey, thinking, stream = binding.stream, tools = [], adaptive = false, noRetries = false) {
	if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('Missing VM provider credential');
	// Provider stream functions read the prompt and tools only from a leading system message; a raw
	// Context reaching them directly would silently drop both.
	const context = normalizeContext({ systemPrompt, messages: [{ role: 'user', content, timestamp: Date.now() }], ...(tools.length ? { tools } : {}) });
	let responseStatus;
	let codexStage = 'no-response';
	const options = {
		...(noRetries ? { maxRetries: 0 } : {}),
		apiKey, reasoning: thinking && thinking !== 'off' ? thinking : undefined,
		onResponse({ status }) { responseStatus = status; codexStage = 'incomplete'; },
		onProviderStreamEvent(event) {
			codexStage = 'incomplete';
			if (event?.type !== 'error' && event?.type !== 'response.failed') return;
			const code = event.response?.error?.code ?? event.error?.code ?? event.code;
			const known = ['model_not_found', 'unsupported_model', 'invalid_request_error', 'invalid_api_key', 'context_length_exceeded', 'server_error'];
			codexStage = `event ${known.includes(code) ? code : 'unknown'}`;
		},
	};
	if (tools.length && binding.model.provider === 'alibaba' && binding.model.api === 'openai-completions') {
		options.onPayload = payload => ({ ...payload, parallel_tool_calls: false });
	}
	const events = stream(binding.model, context, options);
	const fragments = new Map();
	const fd = Number(process.env.WAVE_DRAFT_FD), call = Number(process.env.WAVE_DRAFT_CALL);
	let preview = Number.isInteger(fd) && fd >= 3 && Number.isInteger(call) && call > 0;
	const openModes = new Set();
	const writeFrame = (mode, text) => {
		if (!preview) return;
		const frame = Buffer.from(JSON.stringify([call, mode, text]) + '\n');
		try {
			const written = writeSync(fd, frame);
			// Short nonblocking writes drop only this frame; a later frame still gets through.
			if (written !== frame.length) return;
		} catch (error) {
			const code = error && typeof error === 'object' ? error.code : undefined;
			if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return;
			if (code === 'EPIPE' || code === 'EBADF' || code === 'ENXIO') preview = false;
		}
	};
	// Display-only forwarding of the model's own stream. Lossy: a full pipe drops frames
	// without waiting or disabling later frames; it never alters the proposal.
	const send = (mode, text) => {
		if (typeof text !== 'string' || !text) return;
		openModes.add(mode);
		for (const part of text.matchAll(/[\s\S]{1,64}/gu)) writeFrame(mode, part[0]);
	};
	const end = (mode) => {
		if (!openModes.delete(mode)) return;
		writeFrame(mode, '');
	};
	const activity = Number(process.env.WAVE_ACTIVITY_FD);
	let nextSignal = Number.isSafeInteger(activity) && activity >= 3 ? 0 : Infinity;
	try {
		for await (const event of events) {
			const now = performance.now();
			if (now >= nextSignal) {
				nextSignal = now + 1000;
				try { writeSync(activity, '.'); } catch { /* Nonblocking, display only. Drop this sample. */ }
			}
			if (event.type === 'text_delta') send('text', event.delta);
			else if (event.type === 'thinking_delta') send('reasoning', event.delta);
			else if (event.type === 'thinking_end') end('reasoning');
			else if (event.type === 'text_end') end('text');
			else if (event.type === 'toolcall_delta') fragments.set(event.contentIndex, (fragments.get(event.contentIndex) ?? '') + event.delta);
			else if (event.type === 'toolcall_end') {
				const raw = fragments.get(event.contentIndex);
				let args = raw;
				try { args = raw === undefined ? event.toolCall.arguments : JSON.parse(raw); } catch { /* keep raw text */ }
				send('tool', JSON.stringify({ name: event.toolCall.name, arguments: args }));
				end('tool');
			}
		}
	} finally {
		end('reasoning');
		end('text');
	}
	const message = await events.result();
	if (message.stopReason === 'error') {
		const detail = message.errorMessage ?? '';
		const status = /^[45]\d{2}$/.test(String(responseStatus)) ? String(responseStatus) :
			/^(?:HTTP )?([45]\d{2})(?=\s|:|$)/.exec(detail)?.[1];
		if (status === '429') throw new ProviderFailure('VM provider HTTP 429 rate limited');
		if (status === '403') throw new ProviderFailure('VM provider HTTP 403 access denied');
		if (status === '400' && binding.model.provider === 'claude-code' && /billing[- ]header|cc_version|user-agent|claude code version/i.test(detail)) {
			throw new ProviderFailure('VM provider HTTP 400 check Claude headers');
		}
		if (status === '400' && /model_not_found|model.*not supported/i.test(detail)) {
			throw new ProviderFailure('VM provider HTTP 400 unsupported model');
		}
		if (!status && binding.model.provider === 'openai-codex') throw new ProviderFailure(`VM provider stream failed: ${codexStage}`);
		throw new ProviderFailure(status ? `VM provider HTTP ${status}` : 'VM provider stream failed');
	}
	if (adaptive && message.role === 'assistant' && message.stopReason === 'length' &&
		message.provider === binding.model.provider && message.model === binding.model.id) return { adaptiveStop: 'length' };
	if (message.role !== 'assistant' || !['stop', 'toolUse'].includes(message.stopReason) || message.provider !== binding.model.provider ||
		message.model !== binding.model.id || (!tools.length && (message.stopReason === 'toolUse' || message.content.some(block => block.type === 'toolCall')))) throw new Error('Invalid VM provider response');
	// Streaming SDKs can repair partial JSON for display. Never execute that approximation.
	for (const [index, block] of message.content.entries()) {
		if (block.type !== 'toolCall') continue;
		const raw = fragments.get(index);
		try {
			if (!raw || !isDeepStrictEqual(JSON.parse(raw), block.arguments)) throw new Error('incomplete tool arguments');
			block.rawArguments = raw;
		} catch {
			// An invalid call goes through the broker's existing bounded correction.
			block.arguments = null;
		}
	}
	return message;
}

class ProviderFailure extends Error {}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	try {
		const [, , selected, system, thinking] = process.argv;
		if (selected === '--workflow-windows') {
			const models = JSON.parse(readFileSync(0, 'utf8'));
			const limits = {};
			for (const name of models) {
				try {
					const { contextWindow, maxTokens } = route(name, {}).model;
					limits[name] = { contextWindow, maxTokens };
				} catch { /* Custom models require an explicit catalog entry. */ }
			}
			console.log(JSON.stringify(limits));
		} else if (selected === '--catalog-transport') {
			console.log(catalogBinding(system) ? 'native' : 'cli');
		} else if (selected === '--resolve-codex') {
			const entry = codexCatalogEntry(system);
			console.log(JSON.stringify(entry ? { providers: { 'openai-codex': { models: [entry] } } } : null));
		} else {
			await runProvider(selected, system, thinking);
		}
	} catch (error) {
		process.stderr.write(error instanceof ProviderFailure ? `${error.message}\n` : 'VM provider request failed\n');
		process.exitCode = 1;
	}
}

function attemptToken(provider) {
	if (provider === 'claude-code') return process.env.CLAUDE_CODE_OAUTH_TOKEN;
	if (provider === 'openai-codex') return JSON.parse(readFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'utf8')).tokens?.access_token;
	const auth = JSON.parse(readFileSync(join(resolveAgentDir(), 'auth.json'), 'utf8'))[provider];
	if (auth?.type !== 'api_key' || typeof auth.key !== 'string' || auth.key.startsWith('!')) throw new Error('Missing VM provider credential');
	return auth.key;
}

async function runProvider(selected, system, thinking) {
		const binding = route(selected);
		const token = attemptToken(binding.model.provider);
		const policy = JSON.parse(process.argv[5]);
		const message = await propose(binding, system, readFileSync(0, 'utf8'), token, thinking, binding.stream, toolsFor(policy), policy.adaptiveCall === true, policy.noRetries === true);
		if (message.adaptiveStop === 'length') {
			console.log(JSON.stringify({ adaptiveStop: 'length' }));
			return;
		}
		console.log(JSON.stringify({ type: 'message_end', message }));
}
