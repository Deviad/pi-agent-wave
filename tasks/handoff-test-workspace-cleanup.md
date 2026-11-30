# Keep workspace-preparation test files out of the checkout

- [x] In `dispatch-workspace-preparation.test.ts`, the Herdr dispatch test failed before the fix because init stdout contained the installer message and the run path. It passed after routing installer diagnostics to stderr.
- [x] Workspace fixtures use unique `test-` directories and keep their teardown. Two separate focused runs left no `test-*` fixture behind. The stale checkout artifact was moved out of the repository and remained absent after the package suite (735 passed, 11 skipped, 0 failed).
