// Holds one attempt's collection lock in a separate process until its stdin closes, standing in for a
// second supervisor that is collecting the same attempt. Prints "held" once it has the lock.
import { tryCollectionLock } from "../../lib/collection-lock.ts";

const [dbPath, attemptKey] = process.argv.slice(2);
const release = tryCollectionLock(dbPath!, attemptKey!);
if (!release) {
	console.log("refused");
	process.exit(3);
}
console.log("held");
process.stdin.resume();
process.stdin.on("end", () => { release(); process.exit(0); });
