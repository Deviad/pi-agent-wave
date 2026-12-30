import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import extension from '../../index.ts';

// Stop at the launch boundary. The journey owns registration and scripted settlement.
export async function inspectReview(store, repo, runId, op, attemptKey) {
  assert.equal(process.env.DELEGATE_GRAPH_DB, store.dbPath);
  let tool, task;
  extension({
    registerCommand() {}, registerTool(t) { if (t.name === 'delegate_graph') tool = t; },
    on() {}, sendMessage() {}, registerMessageRenderer() {},
    async exec(command, args, options) {
      if (!args.includes('start')) {
        const result = spawnSync(command, args, {cwd:options?.cwd, encoding:'utf8'});
        return {code:result.status ?? 1, stdout:result.stdout, stderr:result.stderr, killed:false};
      }
      task = readFileSync(join(args[args.indexOf('start') + 1], 'task.md'), 'utf8');
      throw new Error('fixture stop before worker launch');
    }
  });
  const result = await tool.execute('probe', {op:'dispatch', runId, operationId:op.id, transport:'headless'}, undefined, () => {},
    {cwd:repo, mode:'headless', sessionManager:{getSessionId:()=> 'owner'}, ui:{notify(){}}});
  assert.equal(result.details.error, 'fixture stop before worker launch');
  assert.ok(task);
  assert.equal(task.split(store.reviewPolicy(runId).rubric).length, 2);
  assert.ok(task.startsWith(store.reviewerContext(runId, op.id, attemptKey).instructions));
}
