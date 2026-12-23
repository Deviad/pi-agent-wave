import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';

// Node skips type stripping under node_modules. Only this service child loads these files.
const modules = new Set([
	'./collection-service.ts', '../lib/collection-grant.ts', '../lib/collection-profile.ts',
].map(path => new URL(path, import.meta.url).href));
const hook = registerHooks({
	load(url, context, next) {
		if (!modules.has(url)) return next(url, context);
		const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'));
		return { format: 'module', source, shortCircuit: true };
	},
});
try {
	await import('./collection-service.ts');
} finally {
	hook.deregister();
}
