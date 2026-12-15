#!/usr/bin/env python3
"""Drives the launcher's cleanup with resource state that names directories outside the run directory.

Everything lives under one temporary root: a disposable home with files in it, and a run directory beside
it. Each case reports what cleanup refused and whether the home survived. Nothing here reaches a model.
"""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
spec = importlib.util.spec_from_file_location("delegate_core_containment", SCRIPTS / "delegate_core.py")
assert spec and spec.loader
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)
core.ACTIVE_TRANSPORT = "headless"


def layout() -> tuple[Path, Path, Path, Path]:
    root = Path(tempfile.mkdtemp(prefix="cleanup-containment-")).resolve()
    home = root / "home"
    (home / "Documents").mkdir(parents=True)
    (home / "Documents" / "keep.txt").write_text("keep\n", encoding="utf-8")
    (home / "keep.txt").write_text("keep\n", encoding="utf-8")
    run_dir = root / "graph" / "runs" / f"{core.RUN_PREFIX}run-aaaaaaaa-op-bbbbbbbb.x1"
    attempt = run_dir / "acpx" / "dg-worker"
    (attempt / "acpx-home").mkdir(parents=True)
    (attempt / "prompt.md").write_text("task\n", encoding="utf-8")
    return root, home, run_dir, attempt


def home_intact(home: Path) -> bool:
    return (home / "keep.txt").is_file() and (home / "Documents" / "keep.txt").is_file()


def base(run_dir: Path, attempt: Path) -> dict[str, object]:
    return {"execution": "acpx-agentfs", "agent": "dg-worker", "run_dir": str(run_dir), "operation_id": "op", "attempt_dir": str(attempt), "acpx_home": str(attempt / "acpx-home"), "provider_links": [], "tab": None, "pane": None}


def remove_case(fields: dict[str, str]) -> dict[str, object]:
    _root, home, run_dir, attempt = layout()
    resource = {**base(run_dir, attempt), **{key: value.replace("$HOME", str(home)).replace("$RUN", str(run_dir)) for key, value in fields.items()}}
    removed, refusals = core.remove_owned_directories(run_dir, resource)
    return {"refusals": refusals, "removed": [str(path) for path in removed], "homeIntact": home_intact(home), "attemptRemains": attempt.exists(), "runRemains": run_dir.is_dir()}


def symlink_case(kind: str) -> dict[str, object]:
    _root, home, run_dir, attempt = layout()
    if kind == "internal":
        link = run_dir / "alias"
        link.symlink_to(attempt.parent, target_is_directory=True)
        claimed = link / attempt.name
    elif kind == "leaf":
        link = run_dir / "acpx" / "escape"
        link.symlink_to(home, target_is_directory=True)
        claimed = link
    else:
        link = run_dir / "escape"
        link.symlink_to(home, target_is_directory=True)
        claimed = link / "Documents"
    resource = {**base(run_dir, attempt), "attempt_dir": str(claimed), "acpx_home": str(claimed)}
    removed, refusals = core.remove_owned_directories(run_dir, resource)
    return {"refusals": refusals, "removed": [str(path) for path in removed], "homeIntact": home_intact(home)}


def swapped_parent_case() -> dict[str, object]:
    root, home, run_dir, attempt = layout()
    sentinel = home / attempt.name / "keep.txt"
    sentinel.parent.mkdir()
    sentinel.write_text("keep\n")
    validate = core.owned_cleanup_directories

    def swap_after_validation(directory, resource):
        result = validate(directory, resource)
        attempt.parent.rename(root / "detached")
        attempt.parent.symlink_to(home, target_is_directory=True)
        return result

    core.owned_cleanup_directories = swap_after_validation
    _, refusals = core.remove_owned_directories(run_dir, base(run_dir, attempt))
    return {"refusals": refusals, "homeIntact": sentinel.is_file() and sentinel.read_text() == "keep\n"}


def abort_case() -> dict[str, object]:
    _root, home, run_dir, attempt = layout()
    resource = {**base(run_dir, attempt), "attempt_dir": str(home), "acpx_home": str(home / "Documents")}
    failures = core.abort_acpx_attempt(
        run_dir, resource,
        cancel_attempt=lambda _r: {"noSession": True},
        provider_verifier=lambda _r: True,
        command_runner=lambda _a, **_k: subprocess.CompletedProcess([], 0, "", ""),
        tab_closer=lambda _d, _t: None,
    )
    return {"failures": failures, "homeIntact": home_intact(home)}


def cli_case() -> dict[str, object]:
    """The shipped `cleanup` command reading a state.json whose resource names the home directory."""
    root, home, run_dir, attempt = layout()
    resource = {**base(run_dir, attempt), "attempt_dir": str(home), "acpx_home": str(home / "Documents")}
    (run_dir / "state.json").write_text(json.dumps({"resources": [resource]}), encoding="utf-8")
    env = {**os.environ, "DELEGATE_GRAPH_DB": str(root / "graph" / "delegate-graph.db")}
    result = subprocess.run([sys.executable, str(SCRIPTS / "headless_delegate.py"), "cleanup", str(run_dir)], capture_output=True, text=True, env=env, check=False)
    return {"exit": result.returncode, "output": (result.stdout + result.stderr)[-2000:], "homeIntact": home_intact(home)}


def literal_run_dir_case() -> dict[str, object]:
    """A run_dir reached through a symlink (macOS /tmp -> private/tmp) must still contain its own attempt.

    Regression: remove_owned_directories compared a resolved candidate against an UNRESOLVED root, so on
    macOS every /tmp attempt was falsely refused as outside the run directory. The root is now resolved.
    """
    raw_root = Path(tempfile.mkdtemp(prefix="cleanup-containment-")).resolve()
    home = raw_root / "home"
    (home / "Documents").mkdir(parents=True)
    (home / "keep.txt").write_text("keep\n", encoding="utf-8")
    (home / "Documents" / "keep.txt").write_text("keep\n", encoding="utf-8")
    alias = raw_root.parent / f"{raw_root.name}-alias"
    alias.symlink_to(raw_root, target_is_directory=True)
    run_dir = alias / "graph" / "runs" / f"{core.RUN_PREFIX}run-aaaaaaaa-op-bbbbbbbb.x1"
    attempt = run_dir / "acpx" / "dg-worker"
    (attempt / "acpx-home").mkdir(parents=True)
    (attempt / "prompt.md").write_text("task\n", encoding="utf-8")
    resource = base(run_dir, attempt)
    removed, refusals = core.remove_owned_directories(run_dir, resource)
    return {"refusals": refusals, "removed": [str(path) for path in removed], "homeIntact": home_intact(home), "attemptRemains": attempt.exists()}


def main() -> None:
    case = sys.argv[1]
    if case == "remove":
        print(json.dumps(remove_case(json.loads(sys.argv[2]))))
    elif case == "symlink":
        print(json.dumps(symlink_case(sys.argv[2])))
    elif case == "swap":
        print(json.dumps(swapped_parent_case()))
    elif case == "abort":
        print(json.dumps(abort_case()))
    elif case == "cli":
        print(json.dumps(cli_case()))
    elif case == "literal":
        print(json.dumps(literal_run_dir_case()))
    else:
        raise SystemExit(f"unknown case {case}")


if __name__ == "__main__":
    main()
