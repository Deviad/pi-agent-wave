"""Test-only python shim for `delegate.ts` via its PYTHON env hook.

Runs the original `headless_delegate.py` / `delegate_core.py` pipeline unmodified
(argument parsing, credential preflight, `prepare_acpx_attempt`, `vm_dispatch.configure`,
`vm_snapshot.py`, state mutation, stdout JSON contract) and replaces only the final
`launch_headless_worker` spawn of the paid VM worker with an idle local `/bin/sleep`.
"""
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys


def main() -> None:
    original = Path(sys.argv[1]).resolve()
    remaining = sys.argv[2:]
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(original.parent))
    import delegate_core

    def launch_without_paid_worker(resource, _environment):
        pid = subprocess.Popen(
            ["/bin/sleep", "600"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        ).pid
        Path(resource["headless_stdout"]).write_text("", encoding="utf-8")
        Path(resource["headless_stderr"]).write_text("", encoding="utf-8")
        Path(resource["headless_status"]).write_text(
            json.dumps({"schemaVersion": 1, "workerPid": pid, "exitCode": None}) + "\n",
            encoding="utf-8",
        )
        log_path = os.environ.get("WAVE_TEST_NO_SPAWN_LOG")
        if log_path:
            run_dir = Path(resource["run_dir"])
            applied_file = run_dir / "vm-applied.json"
            record = {
                "pid": pid,
                "runDir": str(run_dir),
                "attemptKey": resource["acpx_attempt_key"],
                "agent": resource["agent"],
                "node": resource["node"],
                "readOnly": bool(resource["read_only"]),
                "vmBuild": resource.get("vm_build"),
                "vmApplied": json.loads(applied_file.read_text(encoding="utf-8")) if applied_file.exists() else None,
            }
            with open(log_path, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, sort_keys=True) + "\n")
                handle.flush()
        return pid

    delegate_core.launch_headless_worker = launch_without_paid_worker
    sys.argv = [str(original), *remaining]
    runpy.run_path(str(original), run_name="__main__")


if __name__ == "__main__":
    main()
