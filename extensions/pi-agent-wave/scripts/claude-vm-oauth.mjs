import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ModelRuntime, readStoredCredential } from '@earendil-works/pi-coding-agent';
import registerClaude from '../claude-code-auth.ts';

const provider = 'claude-code';

// The standalone Pi auth CLI may not discover extension providers. Use only the
// packaged registration and Pi's own locked refresh, never a project extension.
export async function resolveClaude(agentDir) {
	const authPath = join(agentDir, 'auth.json');
	const stored = () => readStoredCredential(provider, authPath);
	if (stored()?.type !== 'oauth') throw new Error('Claude OAuth required');
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	registerClaude({ registerCommand() {}, registerProvider: (id, spec) => runtime.registerProvider(id, spec) });
	const result = await runtime.getAuth(provider, { env: {}, minOAuthValidityMs: 0 });
	const fresh = stored();
	if (fresh?.type !== 'oauth' || !fresh.access || !(fresh.expires > Date.now()) || result?.auth.apiKey !== fresh.access) {
		throw new Error('Claude OAuth refresh did not produce a current credential');
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { await resolveClaude(process.env.PI_CODING_AGENT_DIR); }
	catch { process.exitCode = 1; }
}
