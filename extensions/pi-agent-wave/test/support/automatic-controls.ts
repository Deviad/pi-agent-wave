import { materialize } from '../../lib/adaptive/check-catalog.ts';
import { renderNovel } from '../../lib/adaptive/novel-check.ts';

// Data bridge only. Guest programs are never passed to a host interpreter.
process.stdout.write(JSON.stringify([
	materialize('timer-red', {}), materialize('timer-green', {}),
	materialize('default-locale', { locale: 'en-GB' }), materialize('default-locale', { locale: 'it-IT' }),
	materialize('hook-red', {}), materialize('hook-green', {}),
	...['pdf', true, 1, null].map(equals => renderNovel({ path: 'format.json', property: 'format', equals })),
]));
