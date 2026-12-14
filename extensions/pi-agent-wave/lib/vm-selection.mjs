import { execFileSync } from 'node:child_process';

const invalid = 'Invalid PI_WAVE_VM_GENERATIONS: expected unique marker sets and trusted SHA-256 pins';

export function generationRules() {
	const explicit = process.env.PI_WAVE_VM_GENERATION;
	if (explicit !== undefined) return [{ markers: [], pin: explicit }];
	const config = process.env.PI_WAVE_VM_GENERATIONS;
	if (config === undefined) return [];
	if (Buffer.byteLength(config) > 32768) throw new Error(invalid);
	let rules;
	try { rules = JSON.parse(config); } catch { throw new Error(invalid); }
	if (!Array.isArray(rules) || !rules.length || rules.length > 64) throw new Error(invalid);
	const seen = new Set();
	for (const rule of rules) {
		if (!rule || typeof rule !== 'object' || Object.keys(rule).sort().join(',') !== 'markers,pin' ||
			typeof rule.pin !== 'string' || !/^[a-f0-9]{64}$/.test(rule.pin) ||
			!Array.isArray(rule.markers) || rule.markers.length > 32 ||
			rule.markers.some(name => typeof name !== 'string' || !/^[a-zA-Z0-9_.+-]{1,128}$/.test(name) || name === '.' || name === '..')) {
			throw new Error(invalid);
		}
		const key = rule.markers.sort().join(',');
		if (seen.has(key) || new Set(rule.markers).size !== rule.markers.length) throw new Error(`${invalid} (duplicate)`);
		seen.add(key);
	}
	return rules;
}

export function selectedPin(workspace) {
	const rules = generationRules();
	if (!rules.length) return undefined;
	const markers = new Set(rules.flatMap(rule => rule.markers));
	const found = new Set();
	if (workspace && markers.size) {
		let tree;
		try {
			tree = execFileSync('git', ['--no-replace-objects', 'ls-tree', '-rz', '--full-tree', 'HEAD'], {
				cwd: workspace, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
				env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' },
			});
		} catch { throw new Error('Cannot select VM generation: check repository HEAD or supply PI_WAVE_VM_GENERATION'); }
		for (const entry of tree.split('\0')) {
			if (!/^100(?:644|755) blob /.test(entry)) continue;
			const path = entry.slice(entry.indexOf('\t') + 1);
			const name = path.slice(path.lastIndexOf('/') + 1);
			if (markers.has(name)) found.add(name);
		}
	}
	const choice = rules.find(rule => rule.markers.length === found.size && rule.markers.every(name => found.has(name)));
	if (!choice) throw new Error('No approved VM generation for this marker combination; configure PI_WAVE_VM_GENERATIONS or pin explicitly');
	return choice.pin;
}
