import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '../sqlite.ts';
import { GraphStore, CURRENT_SCHEMA_VERSION } from '../store.ts';
import { BUILD_GRAPH } from '../graph-core.ts';
import { createHeadlessAcpxAttemptIdentity } from '../lib/acpx-types.ts';

const MODEL = 'openai-codex/gpt-5.6-sol';
const POLICY = {
	input: { kind: 'model' as const, model: MODEL, reason: 'offline' },
	routes: BUILD_GRAPH.nodes.map(({ role }) => ({ role, tier: 'exact' as const, chain: [MODEL], thinking: 'high' as const, session: true, capabilityFloor: 'planning' as const, selectionSource: 'model' as const, promoted: false, promotionReason: null })),
};

function fixture() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'settlement-immutability-')));
	const repo = join(dir, 'repo'); mkdirSync(repo);
	const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
	git('init', '-q', '-b', 'main');
	writeFileSync(join(repo, 'seed'), 'seed');
	git('add', '.');
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
	return { dir, repo, dbPath: join(dir, 'graph.db') };
}

/** A run with one settled research attempt, returning its key and the operation it belongs to. */
function settledAttempt(dbPath: string, repo: string) {
	const store = new GraphStore({ dbPath });
	try {
		const runId = store.initRun('immutability', 'build', 'fixture', POLICY, undefined, { dispatchWorkspaceRoot: repo, adaptiveBuild: { version: 2, mode: 'off' } }).runId;
		const op = store.next(runId).operations[0]!;
		const identity = createHeadlessAcpxAttemptIdentity({ runId, operationId: op.id, role: BUILD_GRAPH.nodes.find(n => n.name === op.node)!.role, modelAttempt: 0, transientAttempt: 0, selectedModel: MODEL, agent: 'codex' });
		store.beginRuntimeAttempt({ identity, sessionId: identity.sessionName, requestId: null, policyDigest: store.policy(runId).digest });
		const answer = store.retainRuntimeContent(Buffer.from('fixture'));
		store.settleRuntimeAttempt({ attemptKey: identity.attemptKey, outcome: { kind: 'exited', exitCode: 0 }, observation: { sessionId: identity.sessionName, requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }, candidate: { kind: 'research', answer, sources: [] } });
		return { runId, operationId: op.id, attemptKey: identity.attemptKey };
	} finally { store.close(); }
}

const SETTLEMENT_COLUMNS = ['outcome_json', 'candidate_json', 'candidate_id', 'observation_json', 'finished_at', 'examined_revision'] as const;
const TABLES = ['runs', 'operations', 'runtime_attempts', 'events', 'graphs'] as const;

function columnsOf(db: Database, table: string): string[] {
	return db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name);
}

function rowsOf(db: Database, table: string, columns: readonly string[]): Record<string, unknown>[] {
	return db.query<Record<string, unknown>, []>(`SELECT ${columns.join(',')} FROM ${table} ORDER BY rowid`).all();
}

/** The trigger v20 actually installed: it omits observation_json (M1). */
const DEFECTIVE_V20_TRIGGER = `CREATE TRIGGER runtime_attempts_settlement_immutable
	BEFORE UPDATE OF outcome_json,candidate_json,candidate_id,finished_at,examined_revision ON runtime_attempts WHEN OLD.outcome_json IS NOT NULL
	BEGIN SELECT RAISE(ABORT, 'runtime settlement is immutable'); END;`;

/** The trigger v19 installed, before examined_revision existed. */
const V19_TRIGGER = `CREATE TRIGGER runtime_attempts_settlement_immutable
	BEFORE UPDATE OF outcome_json,candidate_json,candidate_id,finished_at ON runtime_attempts WHEN OLD.outcome_json IS NOT NULL
	BEGIN SELECT RAISE(ABORT, 'runtime settlement is immutable'); END;`;

function assertSettlementFrozen(dbPath: string, attemptKey: string) {
	const db = new Database(dbPath);
	try {
		for (const column of SETTLEMENT_COLUMNS) {
			const tamper = column === 'examined_revision' ? 'f'.repeat(40) : column.endsWith('_json') ? '{"tampered":true}' : 'tampered';
			assert.throws(() => db.query(`UPDATE runtime_attempts SET ${column}=? WHERE attempt_key=?`).run(tamper, attemptKey),
				/immutable/, `${column} must be immutable once settled`);
		}
		// Collection metadata and the operation-brief flow are not settlement facts and stay writable.
		db.query('UPDATE runtime_attempts SET collection_failed_at=? WHERE attempt_key=?').run('2026-12-16T00:00:00.000Z', attemptKey);
		db.query('UPDATE runtime_attempts SET briefs_through_seq=? WHERE attempt_key=?').run(1, attemptKey);
		assert.equal(db.query<{ collection_failed_at: string }, [string]>('SELECT collection_failed_at FROM runtime_attempts WHERE attempt_key=?').get(attemptKey)?.collection_failed_at, '2026-12-16T00:00:00.000Z');
		assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), [], 'foreign keys hold after migration');
	} finally { db.close(); }
}

test('US-006: a genuine pre-column v19 database migrates forward with every settlement column frozen', () => {
	const { dir, repo, dbPath } = fixture();
	const { attemptKey } = settledAttempt(dbPath, repo);
	const seeded = new Database(dbPath);
	const before = TABLES.map(table => [table, columnsOf(seeded, table).filter(column => column !== 'examined_revision'), rowsOf(seeded, table, columnsOf(seeded, table).filter(column => column !== 'examined_revision'))] as const);
	try {
		// A real v19 shape: the column does not exist and the v19 trigger is the one installed.
		seeded.exec('DROP TRIGGER runtime_attempts_settlement_immutable');
		seeded.exec('ALTER TABLE runtime_attempts DROP COLUMN examined_revision');
		seeded.exec(V19_TRIGGER);
		seeded.exec('DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (19)');
		assert.ok(!columnsOf(seeded, 'runtime_attempts').includes('examined_revision'), 'the fixture really predates the column');
	} finally { seeded.close(); }
	for (let pass = 0; pass < 2; pass++) {
		const migrated = new GraphStore({ dbPath });
		migrated.close();
	}
	const db = new Database(dbPath, { readonly: true });
	try {
		assert.equal(db.query<{ version: number }, []>('SELECT MAX(version) AS version FROM schema_version').get()?.version, CURRENT_SCHEMA_VERSION);
		for (const [table, columns, rows] of before) {
			assert.deepEqual(rowsOf(db, table, columns), rows, `${table} keeps every preexisting column byte-for-byte`);
		}
		assert.deepEqual(db.query('PRAGMA foreign_key_check').all(), []);
	} finally { db.close(); }
	assertSettlementFrozen(dbPath, attemptKey);
	rmSync(dir, { recursive: true, force: true });
});

test('US-006: a database already at v20 with the defective trigger is repaired by a forward migration', () => {
	const { dir, repo, dbPath } = fixture();
	const { attemptKey } = settledAttempt(dbPath, repo);
	const seeded = new Database(dbPath);
	try {
		// The installed v20 shape: the column exists, the trigger omits observation_json.
		seeded.exec('DROP TRIGGER runtime_attempts_settlement_immutable');
		seeded.exec(DEFECTIVE_V20_TRIGGER);
		seeded.exec('DELETE FROM schema_version; INSERT INTO schema_version(version) VALUES (20)');
	} finally { seeded.close(); }
	// Before the repair the observation is mutable: this is the defect, demonstrated on the real shape.
	const defective = new Database(dbPath);
	try {
		defective.query('UPDATE runtime_attempts SET observation_json=? WHERE attempt_key=?').run('{"tampered":true}', attemptKey);
	} finally { defective.close(); }
	const restored = new Database(dbPath);
	try { restored.query('UPDATE runtime_attempts SET observation_json=? WHERE attempt_key=?').run(JSON.stringify({ sessionId: 'restored', requestId: '1', sessionOrigin: 'created', captureStatus: 'complete' }), attemptKey); } finally { restored.close(); }
	const migrated = new GraphStore({ dbPath });
	migrated.close();
	const db = new Database(dbPath, { readonly: true });
	try {
		assert.equal(db.query<{ version: number }, []>('SELECT MAX(version) AS version FROM schema_version').get()?.version, CURRENT_SCHEMA_VERSION);
		assert.ok(CURRENT_SCHEMA_VERSION > 20, 'the repair is a forward migration, not an edit to the already-run v20');
	} finally { db.close(); }
	assertSettlementFrozen(dbPath, attemptKey);
	rmSync(dir, { recursive: true, force: true });
});

test('US-006: a fresh settlement is still writable once, and the brief flow keeps working', () => {
	const { dir, repo, dbPath } = fixture();
	const store = new GraphStore({ dbPath });
	try {
		const { runId, operationId, attemptKey } = settledAttempt(dbPath, repo);
		store.recordOperationBrief({ runId, operationId, text: 'supervisor guidance' });
		const db = new Database(dbPath);
		try {
			assert.equal(db.query<{ n: number }, []>('SELECT count(*) AS n FROM operation_briefs').get()?.n, 1);
			assert.throws(() => db.query('UPDATE runtime_attempts SET candidate_id=? WHERE attempt_key=?').run('other', attemptKey), /immutable/);
		} finally { db.close(); }
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
