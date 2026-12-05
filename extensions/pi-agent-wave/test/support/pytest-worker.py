"""Exercise a writable launch with a local ACPX double; pytest, AgentFS and settlement are real."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys

support = Path(__file__).resolve().parent
sys.path.insert(0, str(support.parent.parent / "scripts"))
import delegate_core as core

root = Path(sys.argv[1]).resolve()
unowned = sys.argv[2] == "unowned"
python = os.environ.get("PI_TEST_PYTEST_PYTHON", sys.executable)
core.ACTIVE_TRANSPORT = "headless"
public_collect = len(sys.argv) == 5
base, home = root / "base", root / "home"
private = root / "runs/delegate-graph-herdr-fixture" if public_collect else root / "private"
base.mkdir(); private.mkdir(mode=0o700, parents=True); (home / ".codex").mkdir(parents=True)
(home / ".codex/auth.json").write_text('{"OPENAI_API_KEY":"offline-fixture"}')
os.environ.update(HOME=str(home), CODEX_HOME=str(home / ".codex"), DELEGATE_GRAPH_DB=str(root / "graph.db"))
for name in ("PYTHONDONTWRITEBYTECODE", "PYTHONPYCACHEPREFIX", "PYTEST_ADDOPTS"):
    os.environ.pop(name, None)
os.chdir(base)
Path("module.py").write_text("answer = 42\n")
Path("test_answer.py").write_text("from module import answer\ndef test_answer(): assert answer == 42\n")
for argv in (["init", "-q"], ["add", "."], ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"]):
    subprocess.run(["git", *argv], check=True)
# Only the paid adapter is substituted. Its prompt child runs in the worker's own environment and cwd.
bin_dir = private / "bin"; bin_dir.mkdir()
adapter = bin_dir / "acpx"
adapter.write_text("#!/bin/sh\nset -eu\ncase \" $* \" in *' --file '*)\n"
                   "printf '# owned edit\\n' >> test_answer.py\n"
                   + shlex.quote(python) + " -m pytest -q test_answer.py > " + shlex.quote(str(private / "pytest.log")) + " 2>&1\n"
                   + ("printf '# unowned edit\\n' >> module.py\n" if unowned else "")
                   + ";; esac\nexec node " + shlex.quote(str(support / "fake-acpx.mjs")) + ' "$@"\n')
adapter.chmod(0o700)
os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ["PATH"]
task = private / "task.md"; task.write_text("Run the owned test.")
model = "openai-codex/gpt-5.6-sol"
args = core.build_parser().parse_args(["start", str(private), "implementer", "--node", "implement", "--model", model, "--access-mode", "owned-write", "--owned-paths-json", '["test_answer.py"]'])
if public_collect:
    args.run_id, args.operation_id = sys.argv[3:5]
r, env = core.prepare_acpx_attempt(private, args, {"run_label":"pytest-fixture"}, "fixture-worker", model, task, "implement")
r.update(run_dir=str(private), agent="fixture-worker", role="implementer", node="implement", tab=None, pane=None, worker_pid=None)
ran = subprocess.run([r["worker_launcher"]], env={**os.environ, **env}, capture_output=True, text=True, timeout=35)
log = private / "pytest.log"
assert ran.returncode == 0, (ran.stderr, log.read_text() if log.exists() else "pytest not reached")
assert "1 passed" in log.read_text()
assert json.loads(Path(r["worker_result"]).read_text())["output"]["outcome"] == {"kind":"exited", "exitCode":0}
if public_collect:
    (private / "state.json").write_text(json.dumps({"resources": [r]}))
    print(json.dumps({key: r[key] for key in ("acpx_attempt_key", "acpx_cancel_script", "agentfs_db_path", "acpx_session")}))
    sys.exit(0)
core.observe_presentation_identity = lambda _: {"presentationVerified":True, "identityMatches":True}
core.close_acpx_attempt = lambda _: {"closed":True}
core.abort_acpx_attempt = lambda *_: []
core.verify_provider_links = lambda *a, **kw: True
core.verify_cleanup_absence = lambda *a, **kw: private / "cleanup.json"
try:
    audit = core.settle_runtime_attempt(private, r)
except core.DelegateError as error:
    assert unowned and "module.py" in str(error), str(error)
    assert not list(private.glob("runtime-settlement-*.json"))
else:
    assert not unowned, "unowned edit was accepted"
    record = json.loads(Path(audit["settlementEvidencePath"]).read_text())
    assert record["candidate"]["kind"] == "coding"
    manifest = json.loads((root / "runtime-content" / record["observation"]["manifest"]["sha256"]).read_text())
    assert [f["path"] for f in manifest["changes"]] == ["test_answer.py"], manifest
assert Path("module.py").read_text() == "answer = 42\n"
assert not list(base.rglob("*.pyc")) and not list(base.rglob(".pytest_cache"))
