/**
 * One acceptance commit in its own process: two of these racing on the same branch worktree prove
 * that the private index and ref mutations serialize (US-008). Prints the commit it proved.
 */
import { commitBranchAcceptance, type ApprovedChange, type BuildTree } from '../../lib/build-worktree.ts';

const [treeJson, run, candidateId, attemptKey, changesJson] = process.argv.slice(2);
if (!treeJson || !run || !candidateId || !attemptKey || !changesJson) throw new Error('usage: branch-acceptance-race <treeJson> <run> <candidate> <attempt> <changesJson>');
const commit = commitBranchAcceptance(JSON.parse(treeJson) as BuildTree, run, candidateId, attemptKey, JSON.parse(changesJson) as ApprovedChange[]);
process.stdout.write(commit);
