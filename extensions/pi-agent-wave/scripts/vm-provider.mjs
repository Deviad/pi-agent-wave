import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import registerClaude from '../claude-code-auth.ts';

export function route(selected) {
	if (selected.startsWith('openai-codex/')) {
		const provider = openaiCodexProvider();
		const model = provider.getModels().find(m => `${m.provider}/${m.id}` === selected);
		if (model) return { model, stream: provider.streamSimple.bind(provider) };
	} else if (selected.startsWith('claude-code/')) {
		let binding;
		registerClaude({ registerCommand() {}, registerProvider(provider, spec) {
			const entry = spec.models.find(m => `${provider}/${m.id}` === selected);
			if (entry) binding = { model: { ...entry, provider, api: spec.api, baseUrl: spec.baseUrl }, stream: spec.streamSimple };
		} });
		if (binding) return binding;
	}
	throw new Error('Unsupported VM provider model');
}

export async function propose(binding, systemPrompt, content, apiKey, thinking, stream = binding.stream) {
	if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('Missing VM provider credential');
	const context = { systemPrompt, messages: [{ role: 'user', content, timestamp: Date.now() }] };
	let responseStatus;
	const options = {
		apiKey, reasoning: thinking && thinking !== 'off' ? thinking : undefined,
		onResponse({ status }) { responseStatus = status; },
	};
	const message = await stream(binding.model, context, options).result();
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
		throw new ProviderFailure(status ? `VM provider HTTP ${status}` : 'VM provider stream failed');
	}
	if (message.role !== 'assistant' || message.stopReason !== 'stop' || message.provider !== binding.model.provider ||
		message.model !== binding.model.id || message.content.some(block => block.type === 'toolCall')) throw new Error('Invalid VM provider response');
	return message;
}

class ProviderFailure extends Error {}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	try {
		const [, , selected, system, thinking] = process.argv;
		const binding = route(selected);
		const token = binding.model.provider === 'claude-code' ? process.env.CLAUDE_CODE_OAUTH_TOKEN :
			JSON.parse(readFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'utf8')).tokens?.access_token;
		const message = await propose(binding, system, readFileSync(0, 'utf8'), token, thinking);
		console.log(JSON.stringify({ type: 'message_end', message }));
	} catch (error) {
		process.stderr.write(error instanceof ProviderFailure ? `${error.message}\n` : 'VM provider request failed\n');
		process.exitCode = 1;
	}
}
