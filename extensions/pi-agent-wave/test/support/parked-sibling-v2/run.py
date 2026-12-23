"""Disposable regression. Only `live --execute` with fresh operator approval may spend credit."""

import hashlib
import io
import json
import os
import shutil
import subprocess as sp
import sys
import tarfile
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACKAGE = HERE.parents[2]
ROOT = PACKAGE.parents[1]
OUT = ROOT / "agent-output/worker-lifecycle-reliability/rollout-v2-capped"
REVISION = "296d0d65f8b07fe438ccfc6d1db0333ad7b9daa5"
FIXTURE_BROKER = "cbede3e867c181f83755f374da8216575d4c61153a3ace73430f1cdc02a1c47d"
CLIENT_CHECK_LIMIT = 2
PROVIDER = "alibaba"
MODEL = "deepseek-v4.1-flash-1214"
ROUTE = f"{PROVIDER}/{MODEL}"
AGENT = Path.home() / ".pi/agent"


def require(condition, reason):
    if not condition:
        raise SystemExit(reason)


def mode_for(args):
    if args == ["rehearse"]:
        return "rehearse"
    if args == ["rehearse", "--extra-probe"]:
        return "extra-probe"
    if args == ["live", "--execute"]:
        return "live"
    raise SystemExit("usage: run.py rehearse [--extra-probe] | live --execute (separate approval required)")


def artifact_id():
    digest = hashlib.sha256(REVISION.encode())
    for name in ("run.py", "race.mjs", "verdict.ts", "client-budget.patch"):
        digest.update(hashlib.sha256((HERE / name).read_bytes()).digest())
    return digest.hexdigest()


def reserve_live(out, identity):
    rehearsal = out / "rehearsed"
    require(rehearsal.is_file() and rehearsal.read_text() == identity, "matching v2 rehearsal required")
    with (out / "one-live-invocation").open("x") as marker:
        marker.write(identity)


def catalog(live):
    config = json.loads((AGENT / "models.json").read_text())["providers"][PROVIDER]
    entry, = [model for model in config["models"] if model["id"] == MODEL]
    require(config["api"] == "openai-completions" and not {"headers", "apiKey", "baseUrl", "api"}.intersection(entry),
            "unexpected provider configuration")
    require(entry["contextWindow"] == 1_000_000 and entry["maxTokens"] == 384_000, "model limits changed")
    url = "http://127.0.0.1:9/v1"  # Replaced by the scripted server before the session opens.
    if live:
        from urllib.parse import urlparse
        url = config["baseUrl"]
        parsed = urlparse(url)
        require(parsed.scheme == "https" and parsed.hostname == "token-plan.maas.qwencloudapi.com"
                and not (parsed.username or parsed.password or parsed.query or parsed.fragment), "unexpected provider URL")
    return {"providers": {PROVIDER: {"api": config["api"], "baseUrl": url, "apiKey": "ALIBABA_API_KEY", "models": [entry]}}}


def apply_client_budget(package):
    require(package.resolve() != PACKAGE, "refusing to patch the checkout")
    sp.run(["git", "apply", "--whitespace=error", "--include=scripts/vm_broker.py", HERE / "client-budget.patch"],
           cwd=package, check=True)


def broker_digest(package):
    return hashlib.sha256((package / "scripts/vm_broker.py").read_bytes()).hexdigest()


def pinned_package(tmp):
    # The checkout can contain later workflow changes. Neither run with those nor discard them.
    relative = PACKAGE.relative_to(ROOT)
    archive = sp.check_output(["git", "archive", REVISION, relative], cwd=ROOT)
    with tarfile.open(fileobj=io.BytesIO(archive)) as bundle:
        bundle.extractall(tmp, filter="data")
    package = tmp / relative
    apply_client_budget(package)
    require(broker_digest(package) == FIXTURE_BROKER, "unexpected fixture broker")
    (package / "node_modules").symlink_to((PACKAGE / "node_modules").resolve(strict=True))
    return package


def environment(tmp):
    env = {k: os.environ[k] for k in ("PATH", "HERDR_ENV", "HERDR_BIN_PATH", "HERDR_WORKSPACE_ID",
                                     "HERDR_TAB_ID", "HERDR_PANE_ID", "HERDR_SOCKET_PATH")}
    require(env["HERDR_ENV"] == "1" and Path(env["HERDR_BIN_PATH"]).is_absolute(), "real Herdr session required")
    tabs = json.loads(sp.check_output([env["HERDR_BIN_PATH"], "tab", "list", "--workspace", env["HERDR_WORKSPACE_ID"]],
                                      timeout=5))["result"]["tabs"]
    require(any(t["tab_id"] == env["HERDR_TAB_ID"] for t in tabs), "missing owner tab")
    env.update(HOME=str(tmp / "h"), TMPDIR=str(tmp / "t"), LANG="en_US.UTF-8", PI_SKIP_VERSION_CHECK="1",
               PI_CODING_AGENT_DIR=str(tmp / "h/.pi/agent"), PI_WAVE_VM_IMAGES=str(Path.home() / ".cache/pi-agent-wave"),
               PI_WAVE_VM_BOOT_CACHE=str(tmp / "boot-cache"), PI_WAVE_VM_NETWORK="offline",
               DELEGATE_GRAPH_DB=str(tmp / "graph.db"), DELEGATE_GRAPH_WORKTREES=str(tmp / "trees"),
               PI_AUTO_COLLECT_INTERVAL_MS="350", GIT_CONFIG_NOSYSTEM="1", PYTHONDONTWRITEBYTECODE="1")
    return env


def fixture(repo, git):
    (repo / "journeys.txt").write_text("pending\n")
    (repo / "client.txt").write_text("pending\n")
    (repo / "start_api.py").write_text('import asyncpg\nprint("test API ready")\n')
    (repo / "slow_client.py").write_text(
        'import time\nfrom pathlib import Path\nassert Path("client.txt").read_text()=="pending\\n"\n'
        'time.sleep(12)\nprint("stable")\n')
    git("init", "-q")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "-qm", "Disposable late sibling")
    return git("rev-parse", "HEAD")


def summary(rows, clean):
    report = rows[-1].copy()
    require(report.get("event") == "complete", "driver exited without a complete report")
    report["clientCheckLimit"] = CLIENT_CHECK_LIMIT
    for row in rows:
        if row.get("event") == "client-fixture":
            report.update({key: row[key] for key in ("expected", "observed", "issues")})
    if not clean:
        report.update(result="INCOMPLETE", cleanup=False)
    return report


def run(tmp, mode, identity):
    env = environment(tmp)
    package = pinned_package(tmp)
    agent = Path(env["PI_CODING_AGENT_DIR"])
    repo = tmp / "r"
    for folder in (agent, repo, tmp / "t"):
        folder.mkdir(parents=True)

    def git(*args):
        return sp.check_output(["git", *args], cwd=repo, env=env, text=True, stderr=sp.PIPE).strip()

    baseline = fixture(repo, git)
    shutil.copyfile(AGENT / "model-routing.jsonc", agent / "model-routing.jsonc")
    (agent / "models.json").write_text(json.dumps(catalog(mode == "live")))
    log = OUT / f"{mode}-{time.time_ns()}.jsonl"
    argv = ["node", "--experimental-strip-types", HERE / "race.mjs", mode, package, AGENT / "bin/wave-verify.sh", baseline, log]
    with log.open("x") as stream:
        print(json.dumps({"mode": mode, "artifact": identity, "head": REVISION, "route": ROUTE,
                          "fixtureBrokerSha256": FIXTURE_BROKER, "clientCheckLimit": CLIENT_CHECK_LIMIT,
                          "baseline": baseline, "offlineGuest": True, "scripted": mode != "live"}), file=stream)
    print(log.relative_to(ROOT), flush=True)
    auth = agent / "auth.json"
    key = "scripted-local-only"
    if mode == "live":
        reserve_live(OUT, identity)
        key = sp.check_output(["pi", "auth", "print-api-key", "--provider", PROVIDER], cwd=repo,
                              text=True, stderr=sp.PIPE, timeout=20).strip()
        require(key and not key.startswith("!") and not any(c.isspace() for c in key), "missing credential")
    auth.write_text(json.dumps({PROVIDER: {"type": "api_key", "key": key}}))
    del key
    try:
        require(auth.stat().st_mode & 0o777 == 0o600, "private auth required")
        proc = sp.run(argv, check=False, cwd=repo, env=env, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    finally:
        auth.unlink(missing_ok=True)
    rows = [json.loads(line) for line in log.read_text().splitlines()]
    unchanged = not git("status", "--porcelain") and git("rev-parse", "HEAD") == baseline
    copies = len(list(tmp.rglob("auth.json")))
    with log.open("a") as stream:
        print(json.dumps({"nodeExit": proc.returncode, "sourceUnchanged": unchanged, "privateAuthCopies": copies}), file=stream)
    require(broker_digest(package) == FIXTURE_BROKER, "fixture broker changed during run")
    return log, rows, proc.returncode, unchanged and copies == 0


def main():
    mode = mode_for(sys.argv[1:])
    os.umask(0o077)
    OUT.mkdir(parents=True, exist_ok=True)
    identity = artifact_id()
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="wlr2.") as scratch:
        tmp = Path(scratch).resolve()
        log, rows, code, clean = run(tmp, mode, identity)
    with log.open("a") as stream:
        print(json.dumps({"scratchRemoved": not tmp.exists()}), file=stream)
    report = summary(rows, clean and not tmp.exists())
    require(identity == artifact_id(), "harness changed during run")
    print(json.dumps(report))
    require(code == 0 and report["result"] == "PASS", "regression incomplete")
    if mode == "rehearse":
        (OUT / "rehearsed").write_text(identity)


if __name__ == "__main__":
    main()
