import { createHash } from 'node:crypto';
import type { CollectionReply } from './collection-reader.ts';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

// The grant reader verifies the private receipt directory. Closing rolls back incomplete reservations.
function reserve<T>(receipt: string, operation: (db: DatabaseSync) => T): T {
	const db = new DatabaseSync(join(receipt, 'collection-usage.sqlite'));
	try {
		db.exec(`BEGIN IMMEDIATE;
			CREATE TABLE IF NOT EXISTS pages(source TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS observations(source TEXT, item TEXT, projection TEXT, PRIMARY KEY(source,item,projection));
			CREATE TABLE IF NOT EXISTS navigation(origin TEXT PRIMARY KEY, next INTEGER NOT NULL)`);
		const allowed = operation(db);
		db.exec('COMMIT');
		return allowed;
	} finally { db.close(); }
}

export function indexReply(receipt: string, source: string, reply: CollectionReply): CollectionReply {
	if (!reply.records.length && reply.gaps.length) return reply;
	return reserve(receipt, db => {
		const prior = db.prepare('SELECT 1 FROM observations WHERE source=? AND item=?');
		const insert = db.prepare('INSERT OR IGNORE INTO observations VALUES (?,?,?)');
		// Empty strings cannot collide with the hex digests of real observations.
		let repeated = !reply.records.length && insert.run(source, '', '').changes === 0;
		const records = reply.records.filter(record => {
			const item = createHash('sha256').update(record.item).digest('hex');
			const projection = createHash('sha256').update(JSON.stringify(record.fields)).digest('hex');
			if (prior.get(source, item)) repeated = true;
			return insert.run(source, item, projection).changes === 1;
		});
		if (!repeated) return reply;
		return { status: records.length ? 'partial' : 'blocked', records,
			gaps: [...new Set([...reply.gaps, 'repeated_page'])], nextPage: null };
	});
}

export function chargePage(receipt: string, source: string, maximum: number) {
	return reserve(receipt, db => db.prepare(`INSERT INTO pages SELECT ?
		WHERE (SELECT count(*) FROM pages) < 20 AND (SELECT count(*) FROM pages WHERE source = ?) < ?`)
		.run(source, source, maximum).changes === 1);
}

export function chargeNavigation(receipt: string, origin: string, interval: number, now = Date.now()) {
	return reserve(receipt, db => db.prepare(`INSERT INTO navigation VALUES (?, ?)
		ON CONFLICT(origin) DO UPDATE SET next = excluded.next WHERE navigation.next <= ?`)
		.run(origin, now + interval, now).changes === 1);
}
