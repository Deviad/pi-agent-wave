import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('diagnostic logic has no authority dependencies; displays cannot open claims', () => {
	const source = (file: string) => readFileSync(join(import.meta.dirname, '..', file), 'utf8');
	for (const file of ['lib/progress-anomaly.ts', 'lib/worker-progress-projection.ts']) {
		const code = source(file);
		const imports = [...code.matchAll(/^import (?!type )[^;]+?from ['"]([^'"]+)['"]/gm)].map(match => match[1]);
		const allowed = new Set(['node:path', 'node:crypto', './vm-work.ts', './vm-progress.ts', './progress-anomaly.ts']);
		assert.ok(imports.length > 0);
		assert.deepEqual(imports.filter(specifier => !allowed.has(specifier)), [], file);
		assert.doesNotMatch(code, /\b(?:require|import|notify|fetch|writeFileSync)\s*\(/, file);
	}
	for (const file of ['agent-list.ts', 'commands.ts', 'scripts/worker-view.ts', 'index.ts']) {
		assert.doesNotMatch(source(file), /\bEpisodeLedger\b|\bvm-episode-claim-|\.claim\s*\(/, file);
	}
});

// The VM gate selects a subset of the isolated suite. Keep the Python bridge and
// the progress-specific Node tests in that subset without booting a guest here.
test('VM gate selects progress regressions and the Python discovery bridge', () => {
	const script = readFileSync(join(import.meta.dirname, '../scripts/test-vm.sh'), 'utf8');
	const invocation = script.replace(/\\\n/g, ' ').split('\n').find(line => line.startsWith('scripts/test-isolated.sh '));
	assert.ok(invocation);
	const selected = invocation.split(/\s+/).slice(1);
	const expected = readdirSync(import.meta.dirname).filter(file => /(?:progress|vm-work).*\.test\.ts$/.test(file));
	expected.push('vm-snapshot.test.ts');
	assert.deepEqual(expected.filter(file => !selected.includes(`test/${file}`)), []);
});
