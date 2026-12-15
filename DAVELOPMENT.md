# Development workflow

Once migration registers the local package path, Pi loads directly from:

```text
/Users/spotted/projects/pi-agent-wave/extensions/pi-agent-wave
```

The package is not copied, so normal development does not require reinstalling it.

## Normal loop

1. Update the plan of record first for behavior or scope changes:

   ```text
   specification.md
   ```

2. Edit code under:

   ```text
   extensions/pi-agent-wave/
   ```

3. Run the focused test:

   ```bash
   bun test extensions/pi-agent-wave/test/<relevant-file>.test.ts
   ```

4. Typecheck:

   ```bash
   cd extensions/pi-agent-wave
   npm run typecheck
   cd ../..
   ```

5. In the running Pi session, reload the package:

   ```text
   /reload
   ```

   Then exercise `/delegate`, `/graph`, `/route`, or `/failover`. Restart Pi instead when changing dependencies or `package.json`.

6. Before considering the change complete:

   ```bash
   extensions/pi-agent-wave/scripts/test-isolated.sh

   cd extensions/pi-agent-wave
   npm pack --dry-run --json --ignore-scripts
   npm publish --dry-run --json --ignore-scripts
   cd ../..

   git diff --check
   ```

## Running the tests

Run the suite through the isolated runner, never bare:

```bash
extensions/pi-agent-wave/scripts/test-isolated.sh                      # whole suite
extensions/pi-agent-wave/scripts/test-isolated.sh test/store.test.ts   # chosen files
```

The runner points `HOME` and `TMPDIR` at a throwaway directory and preloads
`test/support/fs-tripwire.mjs`, which refuses any removal of the real home, the temporary directory, the
package, or anything above them. On a clean pass the runner removes its own scratch directory, so repeated
gate runs do not accumulate throwaway homes. On a failure — or with `PI_TEST_KEEP_SCRATCH=1` — it keeps the
directory and prints the scratch path so the run can be inspected. The removal targets only the exact
`mktemp` directory the runner created, never a path derived by walking up from it.

The tests start real launchers, mount AgentFS and remove directories. On 2026-12-04 the bare command,
run against uncommitted collector changes, removed `/Users`: a fixture registered a cancel script one
level below a scratch directory in the real home, the run directory was derived by walking three levels
up from it, and the result was removed recursively without being checked. The product now refuses any
path that is not a run directory (`lib/run-directory.ts`), and the runner exists so that the next
mistake of this kind costs a failed test.

Three further changes close what that fix left open:

- **The run directory is recorded, not derived.** Schema v17 adds `agents.run_directory`. Dispatch stores
  the directory `init` returned, after the ownership check, and collection and pruning read that record
  (`runDirectoryOfAgent`). The record is checked again on every read, and a row whose record and cancel
  script disagree names no run directory. Rows written before v17 have no record and use the checked
  cancel-script location.
- **The AgentFS export checks every path it touches.** `exportOwnedAgentFsChanges` applies a change only
  when its path is relative, has no `.` or `..` component, lies strictly below the workspace and is not
  reached through a symbolic link that leaves it. All paths are checked before the first is applied.
- **No test creates scratch in the operator's real home.** The AgentFS tests that need a path outside
  `/tmp` take it from `test/support/outside-tmp-scratch.ts`, which creates it only under the `HOME` the
  runner provides and otherwise skips the test with the reason. To run them:
  `PI_TEST_SCRATCH="$HOME/.pi-agent-wave-test-scratch" extensions/pi-agent-wave/scripts/test-isolated.sh test/durable-run-root.test.ts test/run-inputs.test.ts`

A test that needs the operator's real `~/.pi/agent` or a real provider login cannot pass under the
runner. Run that one file on its own, on purpose, and only then. The scratch directory is under `/tmp`
by default; the AgentFS sandbox passes writes through to `/tmp`, so a test that must observe a refused
write needs `PI_TEST_SCRATCH` set to a folder outside it.

When writing a test:

- Register workers in the launcher's own layout, `<graph home>/runs/delegate-graph-herdr-<label>/acpx/<worker>/cancel-acpx.sh`.
- Keep scratch under `tmpdir()`. A test that needs a home directory creates one and sets `HOME` to it; it never calls `homedir()` for scratch.
- Stop what you started: a module that armed the collector is stopped with `stopAutoCollector()` before its scratch is removed.
- A test of a safety check hands the checked function only paths inside its own scratch tree, so it stays harmless if the check regresses.

## Dependency changes

After modifying `package.json`:

```bash
cd extensions/pi-agent-wave
npm install --ignore-scripts --no-audit --no-fund
npm run typecheck
```

Commit `package-lock.json`, but never `node_modules/`.

## Important

- Never edit or recreate the removed loose extensions.
- Keep the repository at the same absolute path; Pi settings reference it directly.
- Keep the migration manifest. It is needed only to restore the old loose installation.
- Do not run a real migration, publish, commit, or push through the agent unless explicitly authorized.
