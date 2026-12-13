"""Exercise a writable launch with a local ACPX double; pytest, AgentFS and settlement are real."""
import hashlib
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
mode = sys.argv[2]
unowned = mode in ("unowned", "mixed")
probe = mode in ("ordinary", "redirect", "discard", "mixed")
owned = "screen.py" if probe else "test_answer.py"
tooling = mode in ("cold", "warm", "deliberate", "import-write")
python = os.environ.get("PI_TEST_PYTEST_PYTHON", sys.executable)
core.ACTIVE_TRANSPORT = "headless"
public_collect = len(sys.argv) >= 5
base, home = root / "base", root / "home"
private = root / "runs/delegate-graph-herdr-fixture" if public_collect else root / "private"
base.mkdir(); private.mkdir(mode=0o700, parents=True); (home / ".codex").mkdir(parents=True)
(home / ".codex/auth.json").write_text('{"OPENAI_API_KEY":"offline-fixture"}')
os.environ.update(HOME=str(home), CODEX_HOME=str(home / ".codex"), DELEGATE_GRAPH_DB=str(root / "graph.db"))
for name in ("PYTHONDONTWRITEBYTECODE", "PYTHONPYCACHEPREFIX", "PYTEST_ADDOPTS"):
    os.environ.pop(name, None)
os.chdir(base)
if probe:
    Path(owned).write_text("# screen\n")
    os.environ["PROBE_PYTHON"] = python
Path("module.py").write_text("answer = 42\n")
Path("test_answer.py").write_text("from module import answer\ndef test_answer(): assert answer == 42\n")
if tooling:
    os.environ.update(PYTEST_ADDOPTS="--disable-warnings", RUFF_NO_CACHE="false", MYPY_CACHE_DIR=".mypy_cache",
                      COVERAGE_FILE="coverage", COVERAGE_XML="coverage.xml")
    os.environ.pop("IMPORT_LINTER_CACHE_DIR", None)
    Path("sample").mkdir()
    Path("sample/__init__.py").touch()
    Path("sample/one.py").write_text("x = 1\n")
    Path("sample/two.py").write_text("y = 2\n")
    Path(".importlinter").write_text("[importlinter]\nroot_package = sample\n[importlinter:contract:one]\nname = one independent\ntype = forbidden\nsource_modules = sample.one\nforbidden_modules = sample.two\n")
    Path("test_answer.py").write_text('''import subprocess
import sys

from module import answer


def test_answer():
    assert answer == 42
    subprocess.run([sys.executable, "-m", "ruff", "check", "sample"], check=True)
''')
    Path("check-architecture.sh").write_text('exec lint-imports --cache-dir "${IMPORT_LINTER_CACHE_DIR:-.import_linter_cache}"\n')
    if mode == "warm":
        for cache in (".ruff_cache", ".import_linter_cache", ".mypy_cache"):
            Path(cache).mkdir()
            Path(cache, "sentinel").write_text("unchanged")
for argv in (["init", "-q"], ["add", "."], ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base"]):
    subprocess.run(["git", *argv], check=True)
# Only the paid adapter is substituted. Its prompt child runs in the worker's own environment and cwd.
bin_dir = private / "bin"; bin_dir.mkdir()
adapter = bin_dir / "acpx"
commands = ""
if tooling:
    commands = '''export PYTHONPATH=.
ruff check sample
ruff format --check sample
mypy sample
sh check-architecture.sh
lint-imports --no-cache
lint-imports
coverage run -m sample.one
coverage xml -q -o "$COVERAGE_XML.explicit"
coverage xml
coverage xml -q
coverage xml --fail-under=90
test ! -e coverage.xml
test "$PYTEST_ADDOPTS" = '--disable-warnings -p no:cacheprovider'
coverage report > "$COVERAGE_XML.log" 2>&1
if grep -E 'CoverageWarning|file errored' "$COVERAGE_XML.log"; then exit 1; fi
''' + shlex.quote(python) + ''' - <<'PY'
import grimp
import os
from pathlib import Path
import shutil
import subprocess
import xml.etree.ElementTree as ET

for suffix in ('', '.explicit'):
    assert ET.parse(os.environ['COVERAGE_XML'] + suffix).getroot().get('lines-covered') == '1'
import sys

# Bypass the launch wrappers, as a virtual environment or module invocation would.
venv = dict(os.environ, PATH=os.environ['PATH'].split(os.pathsep, 1)[1])
coverage_cli = shutil.which('coverage', path=venv['PATH'])
lint_cli = shutil.which('lint-imports', path=venv['PATH'])
assert coverage_cli and lint_cli and coverage_cli != shutil.which('coverage') and lint_cli != shutil.which('lint-imports')
xml = Path(os.environ['COVERAGE_XML'])
for command in ([sys.executable, '-m', 'coverage'], [coverage_cli], ['coverage']):
    xml.unlink()
    subprocess.run([*command, 'xml', '-q'], env=venv, check=True)
    assert not Path('coverage.xml').exists() and ET.parse(xml).getroot().get('lines-covered') == '1'
subprocess.run([sys.executable, '-m', 'coverage', 'xml', '-o', str(xml) + '.module'], check=True)
assert ET.parse(str(xml) + '.module').getroot().get('lines-covered') == '1'
subprocess.run([lint_cli, '--no-cache'], env=venv, check=True)
probe = Path(os.environ['COVERAGE_FILE']).parent / 'probe'
shutil.copytree('sample', probe / 'sample')
shutil.copyfile('.importlinter', probe / '.importlinter')
(probe / 'sample/one.py').write_text('import sample.two')
os.chdir(probe)
graph = grimp.build_graph('sample', cache_dir=None)
assert {'sample.one', 'sample.two'} <= graph.modules
assert 'sample.two' in graph.find_modules_directly_imported_by('sample.one')
result = subprocess.run(['lint-imports', '--no-cache'], text=True, capture_output=True)
assert result.returncode == 1 and 'one independent BROKEN' in result.stdout, result
PY
'''
    if mode == "deliberate":
        commands += "mkdir -p .ruff_cache; echo deliberate > .ruff_cache/probe\n"
    if mode == "import-write":
        commands += "lint-imports --cache-dir .import_linter_cache\n"
exercise = ("node " + shlex.quote(str(support / "pi-bytecode.mjs")) + " " + mode + "\n" if probe else
            "printf '# owned edit\\n' >> test_answer.py\n" + shlex.quote(python) +
            ' -m pytest -q test_answer.py > "$COVERAGE_XML.pytest.log" 2>&1\n')
adapter.write_text("#!/bin/sh\nset -eu\n"
                   + ('case " $* " in *" close "*|*" cancel "*) exit 1;; esac\n' if mode in ("deliberate", "mixed") else "")
                   + "case \" $* \" in *' --file '*)\n"
                   + exercise
                   + commands
                   + ("printf '# unowned edit\\n' >> module.py\n" if unowned else "")
                   + ";; esac\nexec node " + shlex.quote(str(support / "fake-acpx.mjs")) + ' "$@"\n')
adapter.chmod(0o700)
os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ["PATH"]
task = private / "task.md"; task.write_text("Run the owned test.")
model = "openai-codex/gpt-5.6-sol"
args = core.build_parser().parse_args(["start", str(private), "implementer", "--node", "implement", "--model", model, "--access-mode", "owned-write", "--owned-paths-json", json.dumps([owned])])
if public_collect:
    args.run_id, args.operation_id = sys.argv[3:5]
    args.transient_attempt = int(mode == "warm")
r, env = core.prepare_acpx_attempt(private, args, {"run_label":"pytest-fixture"}, "fixture-worker", model, task, "implement")
r.update(run_dir=str(private), agent="fixture-worker", role="implementer", node="implement", tab=None, pane=None, worker_pid=None)
assert "--disable-warnings" not in str(r)
ran = subprocess.run([r["worker_launcher"]], env={**os.environ, **env}, capture_output=True, text=True, timeout=35)
log = Path(env["COVERAGE_XML"] + ".pytest.log")
assert ran.returncode == 0, (ran.stderr, log.read_text() if log.exists() else "pytest not reached",
                             [p.read_text()[-1500:] for p in Path(r["attempt_dir"]).rglob("worker.stderr.txt")])
assert "1 passed" in log.read_text()
if probe:
    flags = Path(env["COVERAGE_XML"] + ".flags").read_text().strip()
    assert flags == {"ordinary": "True True", "redirect": "False True", "discard": "False False", "mixed": "False False"}[mode], flags
    if mode == "redirect":
        prefix = Path(env["PYTHONPYCACHEPREFIX"])
        assert prefix.is_relative_to(r["attempt_dir"]) and list(prefix.rglob("module.*.pyc"))
assert json.loads(Path(r["worker_result"]).read_text())["output"]["outcome"] == {"kind":"exited", "exitCode":0}
if tooling:
    for cache in (".ruff_cache", ".import_linter_cache", ".mypy_cache"):
        if mode == "warm":
            assert list(Path(cache).iterdir()) == [Path(cache, "sentinel")]
            assert Path(cache, "sentinel").read_text() == "unchanged"
        else:
            assert not Path(cache).exists()
    assert env["RUFF_NO_CACHE"] == "true"
    mypy_cache = Path(env["MYPY_CACHE_DIR"])
    assert mypy_cache.is_relative_to(r["attempt_dir"]) and any(mypy_cache.iterdir())
    scratch = Path(env["IMPORT_LINTER_CACHE_DIR"])
    assert scratch.is_relative_to(r["attempt_dir"]) and list(scratch.rglob("*.json"))
    assert all(Path(env[key]).is_relative_to(r["attempt_dir"]) for key in ("COVERAGE_FILE", "COVERAGE_XML"))
    assert not env["COVERAGE_XML"].startswith(env["COVERAGE_FILE"] + ".")
if public_collect:
    if len(sys.argv) == 6:
        r["policy_digest"] = sys.argv[5]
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
    assert (unowned and "module.py" in str(error)) or (mode == "discard" and "__pycache__" in str(error)), str(error)
    assert not list(private.glob("runtime-settlement-*.json"))
    if mode == "discard":
        evidence = Path(r["cache_evidence"])
        assert evidence.is_relative_to(root / "evidence")
        record = json.loads(evidence.read_text())
        assert record["attemptKey"] == r["acpx_attempt_key"] and record["ownedPaths"] == [str(base / owned)]
        assert hashlib.sha256(evidence.read_bytes()).hexdigest() == evidence.with_name("audit.sha256").read_text()
        assert record["baseRevision"] == r["base_revision"]
        paths = [entry["path"] for entry in record["audit"]["violations"]]
        assert any(p.startswith("__pycache__/module.") for p in paths), paths
        assert any(p.startswith("__pycache__/test_answer.") for p in paths), paths
        assert set(record["digests"]) == {"delta.db", "worker-result.json", "public-answer.txt"}
        for name, digest in record["digests"].items():
            retained = evidence.parent / name
            assert retained.stat().st_mode & 0o777 == 0o400
            assert hashlib.sha256(retained.read_bytes()).hexdigest() == digest
        snapshot = Path(r["agentfs_snapshot"]["path"])
        original = evidence.read_bytes()
        try:
            core.retain_cache_rejection(r, snapshot, record)
        except OSError:
            assert evidence.read_bytes() == original
        else:
            raise AssertionError("duplicate publication replaced retained evidence")
        snapshot.write_bytes(b"corrupt")
        try:
            core.retain_cache_rejection(r, snapshot, record)
        except ValueError as mismatch:
            assert "snapshot changed" in str(mismatch)
        else:
            raise AssertionError("corrupt snapshot accepted")
        assert hashlib.sha256((evidence.parent / "delta.db").read_bytes()).hexdigest() == record["snapshotDigest"]
else:
    assert not unowned and mode != "discard", "unowned edit was accepted"
    record = json.loads(Path(audit["settlementEvidencePath"]).read_text())
    assert record["candidate"]["kind"] == "coding"
    manifest = json.loads((root / "runtime-content" / record["observation"]["manifest"]["sha256"]).read_text())
    assert [f["path"] for f in manifest["changes"]] == [owned], manifest
    if probe:
        blob = root / "runtime-content" / manifest["changes"][0]["after"]["sha256"]
        assert blob.read_bytes() == b"# screen\n# owned edit\n"
assert Path("module.py").read_text() == "answer = 42\n"
assert not list(base.rglob("*.pyc")) and not list(base.rglob(".pytest_cache"))
