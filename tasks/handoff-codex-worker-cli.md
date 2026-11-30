# Restore worker-only Codex CLI selection

Restore the executable selection from `cdf87fe`, not its unrelated changes. Do not change the global CLI, model ID, credentials, or sandbox configuration.

- [x] The provider runtime fixture failed with a missing `CODEX_PATH` before the change and passed afterward. It covers Codex with and without the worker install and leaves the other providers unchanged. Package suite with a pytest-equipped Python on PATH: 735 passed, 11 skipped, 0 failed.
- [x] In `run_14d21ac3-a12b-4189-ad69-12df73164576`, reviewer operation `op_d3f2af0e-84c0-455f-a436-e99b567d4193`, retry 1 retained a 12,559-byte review on `openai-codex/gpt-6.2-astra` without model fallback. Its FAIL verdict concerns the upload implementation, not model access.
