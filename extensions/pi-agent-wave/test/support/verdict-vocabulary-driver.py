#!/usr/bin/env python3
"""Prints the worker-prompt verdict table `delegate_core` holds, so a test can compare it to the TypeScript one."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parents[2] / "scripts" / "delegate_core.py"
spec = importlib.util.spec_from_file_location("delegate_core", MODULE_PATH)
assert spec and spec.loader
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

print(json.dumps({node: list(verdicts) for node, verdicts in module.RUNTIME_VERDICT_NODES.items()}))