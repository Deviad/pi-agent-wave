#!/usr/bin/env python3
"""Launch and supervise visible Delegate Graph Pi agents in Herdr tabs."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
from collections.abc import Callable
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
# Some callers load this module by file path rather than by name, so the sibling import cannot rely on
# the caller having put this directory on the path.
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from cleanup_tree import remove_run_tree
import codex_oauth
from stream_endpoint import probe_stream_endpoint

RESOLVER = SCRIPT_DIR / "resolve-model.mjs"
ACPX_WORKER = SCRIPT_DIR / "acpx-worker.ts"
RUNTIME_SETTLE = SCRIPT_DIR / "runtime-settle.ts"
HEADLESS_SUPERVISOR = SCRIPT_DIR / "headless_supervisor.py"
HOST_SERVICE_LAUNCHER = SCRIPT_DIR / "host_service_launcher.py"
ACPX_CANCEL = SCRIPT_DIR / "acpx-cancel.ts"
ACPX_PLAN = SCRIPT_DIR / "acpx-plan.ts"
NODE = shutil.which("node") or "node"
# Short-lived scratch that must not follow an inherited TMPDIR (a launcher-supplied TMPDIR can be reclaimed
# mid-run). Mirrors SCRATCH_ROOT in lib/agent-paths.mjs; the two must stay identical. Not for run directories.
SCRATCH_ROOT = Path("/tmp").resolve()
# Run directories created before the run root moved under the graph home; require_run_dir accepts them
# for one release so a run started by the previous version can still be collected.
LEGACY_RUN_ROOT = SCRATCH_ROOT
RUN_PREFIX = "delegate-graph-herdr-"
WAIT_TIMEOUT_MS = os.environ.get("PI_DELEGATE_WAIT_TIMEOUT_MS", "3600000")
# How often a Herdr wait asks `herdr agent get` whether the worker still exists; the attempt directory is checked every tick.
HERDR_LIVENESS_INTERVAL_S = float(os.environ.get("PI_DELEGATE_HERDR_LIVENESS_INTERVAL_S", "5"))
# How long after the wait starts a Herdr worker may be absent from the process table: the pane starts the
# launcher after the attempt is registered. Mirrors LAUNCH_GRACE_MS in lib/liveness.ts.
WORKER_LAUNCH_GRACE_S = 60.0
START_READY_TIMEOUT_SECONDS = 10.0
START_RETRY_SECONDS = 0.2
STATE_LOCK_TIMEOUT_SECONDS = 10.0
STATE_LOCK_RETRY_SECONDS = 0.02
STATE_LOCK_ORPHAN_GRACE_SECONDS = 1.0
ACTIVE_TRANSPORT = "herdr"
ROLE_NODES = {
    "thinker": "thinker_plan",
    "implementer": "implement",
    "reviewer": "review",
    "tester": "test",
    "auditor": "audit",
    "searcher": "search",
    "source_search": "source_search",
}


class DelegateError(RuntimeError):
    """A visible delegate could not be launched or verified safely."""


def fail(message: str, code: int = 1) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(code)


def run(
    argv: list[str],
    *,
    check: bool = True,
    capture: bool = True,
    env: dict[str, str] | None = None,
    cwd: Path | None = None,
    timeout: int | None = None,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        argv,
        cwd=cwd,
        timeout=timeout,
        check=False,
        text=True,
        capture_output=capture,
        env=env,
    )
    if check and result.returncode != 0:
        detail = (result.stderr or result.stdout or "no diagnostic output").strip()
        raise DelegateError(f"command failed ({result.returncode}): {argv!r}\n{detail}")
    return result


def require_worker_runtime() -> None:
    for command, expected in (("acpx", "0.13.2"),):
        executable = shutil.which(command)
        if executable is None:
            raise DelegateError(f"ACPX-only delegation requires {command} {expected}")
        version = run([executable, "--version"])
        observed = version.stdout + version.stderr
        if expected not in observed:
            raise DelegateError(f"ACPX-only delegation requires {command} {expected}")


def require_herdr() -> None:
    require_worker_runtime()
    if os.environ.get("HERDR_ENV") != "1":
        raise DelegateError("Herdr-visible delegation requires HERDR_ENV=1")
    for variable in ("HERDR_WORKSPACE_ID", "HERDR_TAB_ID"):
        if not os.environ.get(variable):
            raise DelegateError(f"Herdr-visible delegation requires {variable}")
    if shutil.which("herdr") is None:
        raise DelegateError("Herdr-visible delegation requires the herdr command")


def using_herdr() -> bool:
    return ACTIVE_TRANSPORT == "herdr"


def integration_status() -> str:
    return run(["herdr", "integration", "status"]).stdout


def pi_integration_current(status: str) -> bool:
    return any(line.startswith("pi: current ") for line in status.splitlines())


def ensure_pi_integration() -> None:
    if pi_integration_current(integration_status()):
        return
    print("[delegate-graph] installing Herdr Pi lifecycle integration", file=sys.stderr)
    install = run(["herdr", "integration", "install", "pi"])
    print(install.stdout, install.stderr, sep="", end="", file=sys.stderr)
    if not pi_integration_current(integration_status()):
        raise DelegateError(
            "Herdr Pi lifecycle integration is still unavailable after installation"
        )


def slugify(value: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
    return slug or "worker"


UUID_PATTERN = re.compile(r"([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
RUN_DIR_SLUG_MAX = 40


def run_dir_slug(label: str) -> str:
    """The label part of a run directory's name: the slug with each UUID cut to 8 characters, at most 40 long.

    A worker's working directory is an AgentFS mount nested in this directory, and pi cannot open a working
    directory of 253 characters or more (`worker_cwd_precondition`), so the name is kept short. Uniqueness
    comes from the random suffix `mkdtemp` adds, never from the label.
    """
    return UUID_PATTERN.sub(r"\1", slugify(label))[:RUN_DIR_SLUG_MAX].strip("-") or "worker"


def graph_db_path() -> Path:
    """The graph database, resolved like store.ts: DELEGATE_GRAPH_DB, else DEFAULT_DB_PATH under $HOME."""
    override = os.environ.get("DELEGATE_GRAPH_DB", "").strip()
    return Path(override) if override else Path.home() / ".local" / "share" / "delegate-graph" / "delegate-graph.db"


def run_root() -> Path:
    """Private run directories live beside the graph database, durable across reboots, reclaimed by prune."""
    return graph_db_path().parent / "runs"


def require_run_dir(raw_path: str) -> Path:
    raw = Path(raw_path)
    run_dir = raw.resolve()
    expected = run_root().parent.resolve() / "runs"
    if (raw.is_symlink() or ".." in raw.parts or run_dir.parent not in (expected, LEGACY_RUN_ROOT)
            or not run_dir.name.startswith(RUN_PREFIX) or run_dir.name == RUN_PREFIX):
        raise DelegateError(f"invalid Herdr delegate run directory: {run_dir}")
    if not run_dir.is_dir() or not (run_dir / "state.json").is_file():
        raise DelegateError(f"incomplete Herdr delegate run directory: {run_dir}")
    return run_dir


def read_state(run_dir: Path) -> dict[str, Any]:
    return json.loads((run_dir / "state.json").read_text(encoding="utf-8"))


def write_private_bytes(path: Path, data: bytes) -> None:
    """Create the file already holding mode 600: O_CREAT mode is umask-masked, so it can never be wider."""
    descriptor = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(data)
    os.chmod(path, 0o600)


def write_private(path: Path, content: str) -> None:
    write_private_bytes(path, content.encode("utf-8"))


def write_state(run_dir: Path, state: dict[str, Any]) -> None:
    temporary = run_dir / f".state.json.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    write_private(temporary, json.dumps(state, indent=2, sort_keys=True) + "\n")
    temporary.replace(run_dir / "state.json")
    (run_dir / "state.json").chmod(0o600)


def process_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def clear_orphaned_state_lock(lock: Path) -> bool:
    owner = lock / "owner.json"
    try:
        value = json.loads(owner.read_text())
        pid = int(value["pid"])
    except (FileNotFoundError, KeyError, TypeError, ValueError, json.JSONDecodeError):
        try:
            if time.time() - lock.stat().st_mtime < STATE_LOCK_ORPHAN_GRACE_SECONDS:
                return False
        except FileNotFoundError:
            return True
        pid = -1
    if pid > 0 and process_alive(pid):
        return False
    shutil.rmtree(lock, ignore_errors=True)
    return True


def mutate_state(run_dir: Path, update: Any) -> dict[str, Any]:
    """Serialize one state read-modify-write and retain atomic replacement."""
    lock = run_dir / ".state.lock"
    deadline = time.monotonic() + STATE_LOCK_TIMEOUT_SECONDS
    while True:
        try:
            lock.mkdir(mode=0o700)
            write_private(lock / "owner.json", json.dumps({"pid": os.getpid(), "createdAt": time.time()}))
            break
        except FileExistsError:
            if clear_orphaned_state_lock(lock):
                continue
            if time.monotonic() >= deadline:
                raise DelegateError("timed out acquiring Herdr delegate state lock")
            time.sleep(STATE_LOCK_RETRY_SECONDS)
    try:
        state = read_state(run_dir)
        update(state)
        write_state(run_dir, state)
        return state
    finally:
        shutil.rmtree(lock, ignore_errors=True)


def json_path(payload: str, *keys: str) -> Any:
    value: Any = json.loads(payload)
    for key in keys:
        value = value[key]
    return value


def close_created_tab(run_dir: Path, tab_id: str) -> None:
    if not using_herdr():
        return
    def close(state: dict[str, Any]) -> None:
        if tab_id == state["caller_tab"]:
            raise DelegateError(f"refusing to close caller tab {tab_id}")
        if tab_id in state["closed_tabs"]:
            return
        run(["herdr", "tab", "close", tab_id])
        state["closed_tabs"].append(tab_id)

    mutate_state(run_dir, close)


def command_init(args: argparse.Namespace) -> None:
    if using_herdr():
        require_herdr()
        ensure_pi_integration()
    else:
        require_worker_runtime()
    slug = slugify(args.run_label)
    root = run_root()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    root.chmod(0o700)
    run_dir = Path(tempfile.mkdtemp(prefix=f"{RUN_PREFIX}{run_dir_slug(args.run_label)}.", dir=root))
    run_dir.chmod(0o700)
    write_state(
        run_dir,
        {
            "caller_tab": os.environ.get("HERDR_TAB_ID") if using_herdr() else None,
            "transport": ACTIVE_TRANSPORT,
            "closed_tabs": [],
            "resources": [],
            "run_label": args.run_label,
            "run_slug": slug,
        },
    )
    write_private(
        run_dir / "system-prompt.txt",
        "You are a Delegate Graph leaf agent. Execute only the assigned task using "
        "available tools. Do not delegate recursively. Reply with your complete result as "
        "assistant text; the runtime retains it and the supervisor decides it.\n",
    )
    print(run_dir)


# Nodes whose runtime-v1 answer must end with a verdict line; op=decide takes the value the caller reads there.
RUNTIME_VERDICT_NODES: dict[str, tuple[str, ...]] = {"review": ("PASS", "FAIL"), "test": ("GREEN", "NOT_OK"), "audit": ("PASS", "FAIL"), "source_search": ("DONE", "BLOCKED")}


def resolve_tier(tier: str) -> tuple[list[str], str, bool]:
    chain = [
        model.strip()
        for model in run([NODE, str(RESOLVER), tier, "--list"]).stdout.strip().split(",")
        if model.strip()
    ]
    thinking = run([NODE, str(RESOLVER), tier, "--thinking"]).stdout.strip()
    session = run([NODE, str(RESOLVER), tier, "--session"]).stdout.strip() == "true"
    if not chain or not thinking:
        raise DelegateError(f"model routing returned an incomplete result for tier {tier}")
    return chain, thinking, session


def parse_bool(value: str) -> bool:
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes"}:
        return True
    if normalized in {"0", "false", "no"}:
        return False
    raise DelegateError(f"expected true or false, got {value!r}")


def frozen_route(args: argparse.Namespace) -> dict[str, Any]:
    if args.model:
        reason = (args.reason or "").strip()
        if not reason:
            raise DelegateError("an exact --model lock requires a non-empty --reason")
        if args.chain:
            raise DelegateError("--model and --chain are mutually exclusive")
        return {
            "chain": [args.model],
            "exact": True,
            "policy": args.policy or "exact",
            "policy_digest": args.policy_digest or "-",
            "tier": args.tier or "exact",
            "thinking": args.thinking or "off",
            "session": parse_bool(args.session) if args.session is not None else False,
            "lock_reason": reason,
        }

    tier = args.tier or args.selector
    if not tier:
        raise DelegateError("a frozen --chain with --tier, a tier selector, or an exact --model is required")
    if args.chain:
        chain = [model.strip() for model in args.chain.split(",") if model.strip()]
        if not chain:
            raise DelegateError("frozen --chain must contain at least one model")
        _, default_thinking, default_session = resolve_tier(tier)
    else:
        chain, default_thinking, default_session = resolve_tier(tier)
    return {
        "chain": chain,
        "exact": False,
        "policy": args.policy or f"tier:{tier}",
        "policy_digest": args.policy_digest or "-",
        "tier": tier,
        "thinking": args.thinking or default_thinking,
        "session": parse_bool(args.session) if args.session is not None else default_session,
        "lock_reason": None,
    }



def start_agent_when_ready(argv: list[str]) -> None:
    """Retry only Herdr's transient new-tab shell-readiness rejection."""
    deadline = time.monotonic() + START_READY_TIMEOUT_SECONDS
    while True:
        result = run(argv, check=False)
        if result.returncode == 0:
            return
        detail = (result.stderr or result.stdout or "no diagnostic output").strip()
        if "agent_pane_busy" not in detail or time.monotonic() >= deadline:
            raise DelegateError(
                f"command failed ({result.returncode}): {argv!r}\n{detail}"
            )
        time.sleep(START_RETRY_SECONDS)


def delegation_environment(
    route: dict[str, Any], role: str, label: str, model: str
) -> dict[str, str]:
    """Return frozen identity and failover state inherited by a role worker."""
    return {
        "PI_DELEGATION_KIND": "role",
        "PI_DELEGATION_LABEL": label,
        "PI_DELEGATION_MODEL": model,
        "PI_DELEGATION_POLICY": str(route["policy"]),
        "PI_DELEGATION_POLICY_DIGEST": str(route["policy_digest"]),
        "PI_DELEGATION_ROLE": role,
        "PI_FAILOVER_ROUTE": ",".join(route["chain"]),
        "PI_FAILOVER_TIER": str(route["tier"]),
        "PI_FAILOVER_ROLE": role,
        "PI_FAILOVER_LOCKED": "1" if route["exact"] else "0",
    }


def tab_create_argv(
    workspace: str, cwd: str, label: str, environment: dict[str, str]
) -> list[str]:
    """Build the Herdr tab argv so the worker shell receives its frozen route."""
    argv = [
        "herdr",
        "tab",
        "create",
        "--workspace",
        workspace,
        "--cwd",
        cwd,
        "--label",
        label,
        "--no-focus",
    ]
    for key, value in environment.items():
        argv.extend(["--env", f"{key}={value}"])
    return argv


def operational_instruction(raw: str | None, cwd: Path | None = None) -> str:
    """The worker runs the exact argv from the directory it starts in. The instruction never names an absolute host
    path: on this host a worker that changes into one writes straight to the host, outside the AgentFS overlay, and
    the ownership audit sees nothing (2026-09-12 operations smoke 2)."""
    if not raw:
        return ""
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as error:
        raise DelegateError(f"invalid --command-json: {error}") from error
    if not isinstance(value, dict) or not isinstance(value.get("executable"), str) or not value["executable"] or not isinstance(value.get("args"), list) or not all(isinstance(item, str) for item in value["args"]) or not isinstance(value.get("cwd"), str) or not value["cwd"]:
        raise DelegateError("--command-json requires executable, string args, and cwd")
    if "checkpoint" in value and (not isinstance(value["checkpoint"], str) or not value["checkpoint"]):
        raise DelegateError("--command-json checkpoint must be a path")
    if cwd is not None and Path(value["cwd"]).resolve() != Path(cwd).resolve():
        raise DelegateError("operational command cwd must be the worker working directory")
    argv = [value["executable"], *value["args"]]
    return (
        "\n\nOperational command contract:\n"
        "- Required skill and instruction reads are read-only preparation.\n"
        "- Your first execution command must run this exact argv; do not create a replacement script or run a separate doctor/preflight command first.\n"
        "- cwd: \".\" (the working directory you start in). Never change into an absolute host path: work outside this directory bypasses the sandbox overlay and leaves no audited change.\n"
        f"- argv: {json.dumps(argv, ensure_ascii=False)}\n"
    )


# Strict by default; only an explicit private-launch override discards named paths.
# Told to every worker of a home run. Its working directory is the run's workspace root (the operator's
# home or a directory under it); HOME inside the sandbox is a private directory, so `~` must not be used.
HOME_WORKSPACE_INSTRUCTION = (
    "Home workspace: your working directory is the operator's home workspace (their home directory or a directory under it). "
    "Address every file relative to the current directory, for example ./.config/app/config.toml; `~` and $HOME point to a private "
    "directory, not the operator's home, and absolute paths into the home are refused. Every change you make here is reviewed, "
    "placed after acceptance and can be undone, so edit the files directly. Do not commit inside Git repositories under it: changes "
    "inside .git directories are discarded.\n"
)


def parsed_host_services(raw: str | None) -> list[dict[str, Any]]:
    """Services `op=dispatch` resolved from the operator's registry (lib/host-services.mjs:attachHostServices)."""
    if not raw:
        return []
    try:
        services = json.loads(raw)
    except json.JSONDecodeError as error:
        raise DelegateError(f"--host-services-json is not JSON: {error}") from error
    if not isinstance(services, list):
        raise DelegateError("--host-services-json must be a JSON array")
    for service in services:
        if not (
            isinstance(service, dict)
            and isinstance(service.get("name"), str)
            and isinstance(service.get("description"), str)
            and isinstance(service.get("executable"), str)
            and Path(service["executable"]).is_absolute()
            and isinstance(service.get("args"), list)
            and all(isinstance(arg, str) for arg in service["args"])
            and isinstance(service.get("env"), dict)
            and all(isinstance(key, str) and isinstance(value, str) for key, value in service["env"].items())
            and isinstance(service.get("readyTimeoutSeconds"), int)
        ):
            raise DelegateError(f"--host-services-json holds an invalid service: {service!r}")
    return services


def host_services_instruction(services: list[dict[str, Any]]) -> str:
    """Names each attached service and the variables holding its endpoint; never a path or a port."""
    if not services:
        return ""
    lines = [
        "Host services: the following run on the host, outside your sandbox, for this attempt only, and are stopped when you finish. "
        "Anything they write is not part of your result. Reach them through the environment variables named here:"
    ]
    for service in services:
        variables = ", ".join(f"${name}" for name in sorted(service["env"])) or "none"
        lines.append(f"- {service['name']}: {service['description']} (endpoint variables: {variables})")
    return "\n".join(lines) + "\n"


def stop_host_services(resource: dict[str, Any]) -> list[str]:
    """Stop the services a launcher killed outright left behind; returns one failure per service still running.

    host_service_launcher.py stops its services itself on every exit it lives through. This reads the
    `running.json` it keeps and stops each recorded process group whose start time still matches the
    recorded one, so a reused pid is never signalled. The executable is not compared: a program may
    re-exec itself under another path.
    """
    root = str(resource.get("host_services_root") or "")
    if not root:
        return []
    record = Path(root) / "running.json"
    try:
        entries = json.loads(record.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, json.JSONDecodeError) as error:
        return [f"host service record unreadable: {error}"]
    failures: list[str] = []
    for entry in entries if isinstance(entries, list) else []:
        name, pid, started = str(entry.get("name")), int(entry.get("pid", 0)), str(entry.get("started", "")).strip()
        if pid <= 0 or not started:
            continue
        if run(["ps", "-o", "lstart=", "-p", str(pid)], check=False).stdout.strip() != started:
            continue
        whole_group = run(["ps", "-o", "pgid=", "-p", str(pid)], check=False).stdout.strip() == str(pid)
        for signum in (signal.SIGTERM, signal.SIGKILL):
            try:
                if whole_group:
                    os.killpg(pid, signum)
                else:
                    os.kill(pid, signum)
            # EPERM: a group of zombies on macOS, as in host_service_launcher.GROUP_GONE.
            except (ProcessLookupError, PermissionError):
                break
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and run(["ps", "-o", "pid=", "-p", str(pid)], check=False).stdout.strip():
                time.sleep(0.1)
        if run(["ps", "-o", "pid=", "-p", str(pid)], check=False).stdout.strip():
            failures.append(f"host service {name} (pid {pid}) is still running")
    record.unlink(missing_ok=True)
    return failures


# Mirrored by DEFAULT_IGNORED_PATHS in lib/agentfs-sandbox.ts. The Git index is ignored by default since
# 2026-09-12: a worker that inspects its work with `git status`/`git diff` refreshes the index inside the
# overlay, and the live build measurement refused every such attempt as an unowned change. Ignoring it grants
# no ownership: the index is never exported or staged, and integration refuses Git-internal paths anyway.
DEFAULT_IGNORED_PATHS: tuple[str, ...] = (".git/index",)


def parsed_path_list(raw: str | None, cwd: Path, option: str) -> list[str]:
    if not raw:
        return []
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as error:
        raise DelegateError(f"invalid {option}: {error}") from error
    if not isinstance(value, list) or not all(isinstance(item, str) and item.strip() for item in value):
        raise DelegateError(f"{option} must be a JSON string array")
    return [str((cwd / item).resolve()) if not Path(item).is_absolute() else str(Path(item).resolve()) for item in value]


def operational_checkpoint_path(raw: str | None, cwd: Path) -> str | None:
    """The checkpoint file declared with the operational command, resolved against the worker's cwd."""
    if not raw:
        return None
    value = json.loads(raw)
    checkpoint = value.get("checkpoint") if isinstance(value, dict) else None
    if not isinstance(checkpoint, str) or not checkpoint:
        return None
    return str(Path(checkpoint).resolve()) if Path(checkpoint).is_absolute() else str((cwd / checkpoint).resolve())


def parsed_owned_paths(raw: str | None, cwd: Path) -> list[str]:
    return parsed_path_list(raw, cwd, "--owned-paths-json")


def parsed_ignored_paths(raw: str | None, cwd: Path) -> list[str]:
    """Absent or empty options ignore nothing; explicit paths never grant ownership."""
    if raw is None:
        raw = json.dumps(list(DEFAULT_IGNORED_PATHS))
    return parsed_path_list(raw, cwd, "--ignored-paths-json")


def worker_pi_settings(real_home: Path, thinking: str | None = None) -> dict[str, Any]:
    """Execution-only Pi settings for a headless worker: supervisor defaults, zero packages, the route's thinking level.

    The supervisor's real settings.json must never reach a worker: its packages list
    loads the pi-agent-wave extension, whose entry point fails closed without Herdr
    identity and kills the worker's ACP server (see prd-headless-pi-stdio-lifecycle US-004).
    """
    settings: dict[str, Any] = {"packages": []}
    source = real_home / ".pi" / "agent" / "settings.json"
    parsed: Any = None
    try:
        parsed = json.loads(source.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        parsed = None
    if isinstance(parsed, dict):
        for key in ("defaultProvider", "defaultModel", "defaultThinkingLevel", "compaction", "retry"):
            if key in parsed:
                settings[key] = parsed[key]
    # The frozen route decides how hard a role thinks; the supervisor's own default is only the fallback.
    if isinstance(thinking, str) and thinking.strip():
        settings["defaultThinkingLevel"] = thinking.strip()
    return settings


def provider_from_model(model: str) -> str:
    """Provider prefix of a frozen `provider/model` identifier."""
    return str(model or "").split("/", 1)[0]


def provider_preflight_environment(real_home: Path) -> dict[str, str]:
    """Environment for credential preflight: the real home and its agent dir, never the caller's exports."""
    return {**os.environ, "HOME": str(real_home), "PI_CODING_AGENT_DIR": str(real_home / ".pi" / "agent")}


def agent_for_model(model: str) -> str:
    """Mirror of selectAcpAgent() in lib/acpx-select.ts; a parity test keeps the two in step."""
    if str(model).startswith("openai-codex/"):
        return "codex"
    if str(model).startswith("claude-code/"):
        return "claude"
    return "pi"


def provider_agent_dir(real_home: Path) -> Path:
    return Path(os.environ.get('PI_CODING_AGENT_DIR') or real_home / '.pi' / 'agent').expanduser().resolve()


def snapshot_claude_headers(real_home: Path, destination: Path) -> dict[str, Any] | None:
    source = provider_agent_dir(real_home) / 'claude-code-headers.json'
    try:
        with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise ValueError('unsafe header file')
            config = json.loads(handle.read(4097).decode('utf-8'))
            if info.st_size > 4096 or not isinstance(config, dict) or type(config.get('schemaVersion')) is not int or config['schemaVersion'] != 1:
                raise ValueError('invalid schema')
            version = config.get('claudeCodeVersion')
            if not isinstance(version, str) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
                raise ValueError('invalid version')
    except FileNotFoundError:
        return None
    except (OSError, ValueError, RecursionError) as error:
        raise DelegateError('Invalid or unsafe Claude header configuration; run /claude-headers update') from error
    target = destination / source.name
    data = json.dumps({'schemaVersion': 1, 'claudeCodeVersion': version}).encode('ascii')
    write_private_bytes(target, data)
    return {'kind': 'snapshot', 'link': str(target), 'sha256': hashlib.sha256(data).hexdigest(), 'mode': '0o600'}


def claude_oauth(real_home: Path) -> tuple[str, int]:
    failure = 'worker preflight: valid Pi claude-code OAuth required; sign in to claude-code in Pi'
    source = provider_agent_dir(real_home) / 'auth.json'
    try:
        with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise DelegateError(failure)
            stored = json.load(handle)
    except (OSError, ValueError):
        raise DelegateError(failure) from None
    entry = stored.get('claude-code') if isinstance(stored, dict) else None
    if not isinstance(entry, dict) or entry.get('type') != 'oauth':
        raise DelegateError(failure)
    token, expires = entry.get('access'), entry.get('expires')
    if (not isinstance(token, str) or not re.fullmatch(r'sk-ant-oat[!-~]{30,}', token)
            or type(expires) is not int or expires <= 0):
        raise DelegateError(failure)
    if expires <= time.time() * 1000 and not (isinstance(entry.get('refresh'), str) and entry['refresh'].strip()):
        raise DelegateError(failure)
    return token, expires


def claude_access_token(real_home: Path, private_home: Path, command_runner: Any) -> str:
    token, expires = claude_oauth(real_home)
    if expires > time.time() * 1000:
        return token
    agent_dir = provider_agent_dir(real_home)
    # The provider core can otherwise probe the Keychain or run a paid Claude CLI
    # prompt on refresh failure. Only the absolute Node executable is needed.
    # A non-directory HOME also prevents the core's CLI credential write-back.
    env = {'HOME': '/dev/null', 'PATH': '/dev/null', 'PI_CODING_AGENT_DIR': str(agent_dir)}
    failure = 'Pi claude-code OAuth refresh failed; sign in to claude-code in Pi'
    try:
        result = command_runner([NODE, '--experimental-strip-types', str(SCRIPT_DIR / 'claude-vm-oauth.mjs')],
                                check=False, env=env, cwd=private_home, timeout=60)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise DelegateError(failure) from None
    if result.returncode:
        raise DelegateError(failure)
    token, expires = claude_oauth(real_home)
    if expires <= time.time() * 1000 or result.stdout:
        raise DelegateError(failure)
    return token


def preflight_agent_credentials(agent: str, provider: str, model: str, real_home: Path, command_runner: Any = run) -> str:
    """Check the credential store the executing agent actually reads; structural and offline by design.

    A live probe would cost a model call per dispatch (a one-line `codex exec` consumed ~17k tokens), so
    revoked-but-unexpired tokens are left to the runtime guards: they surface as a transient
    worker-runtime failure and the frozen chain advances.
    """
    if agent == "codex":
        codex_home = Path(os.environ.get("CODEX_HOME") or (real_home / ".codex"))
        auth = codex_home / "auth.json"
        remedy = "codex logout && codex login"
        if not auth.is_file():
            raise DelegateError(f'worker preflight: codex agent has no credential for {model} (missing {auth}); run: {remedy}')
        try:
            payload = json.loads(auth.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise DelegateError(f'worker preflight: codex agent credential is unreadable for {model} ({auth}: {error}); run: {remedy}') from error
        if not isinstance(payload, dict):
            raise DelegateError(f'worker preflight: codex agent credential is not an object for {model} ({auth}); run: {remedy}')
        tokens = payload.get("tokens")
        if isinstance(tokens, dict) and isinstance(tokens.get('access_token'), str) and tokens['access_token'].strip():
            try:
                if codex_oauth.refresh_required(tokens):
                    return 'oauth-refresh-required'
            except (ValueError, TypeError, RecursionError):
                raise DelegateError('worker preflight: Codex OAuth expired or invalid; run codex login') from None
            return str(payload.get("auth_mode") or "chatgpt")
        raise DelegateError(f'worker preflight: codex agent credential for {model} requires tokens.access_token ({auth}); run: {remedy}')
    if agent == "claude":
        claude_oauth(real_home)
        return 'oauth'
    auth_type, _reason = preflight_provider_credential(provider, model, real_home, command_runner=command_runner)
    return auth_type


def preflight_provider_credential(provider: str, model: str, real_home: Path, command_runner: Any = run) -> tuple[str, str | None]:
    """Ask Pi whether the provider reports ready. Non-blocking: a usable credential overrides the answer."""
    argv = ["pi", "auth", "check", "--provider", provider, "--json", "--no-refresh"]
    try:
        result = command_runner(argv, check=False, env=provider_preflight_environment(real_home))
    except Exception as error:
        return "unknown", f"check-unavailable: {error}"
    try:
        payload = json.loads(str(result.stdout or ""))
    except json.JSONDecodeError:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    status = payload.get("status")
    if result.returncode == 0 and status == "ready":
        return str(payload.get("authType") or "unknown"), None
    reason = str(payload.get("reason") or f"status={status if status is not None else 'unparseable'} exit={result.returncode}")
    return str(payload.get("authType") or "unknown"), reason


def materialize_pi_credentials(pi_agent_dir: Path, real_home: Path, provider: str, model: str, command_runner: Any = run) -> dict[str, str]:
    """Write an attempt-private mode-600 auth.json for one provider; never link or rewrite the live store."""
    auth_type, check_reason = preflight_provider_credential(provider, model, real_home, command_runner=command_runner)
    live = real_home / ".pi" / "agent" / "auth.json"
    entry: Any = None
    if live.exists():
        try:
            stored = json.loads(live.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise DelegateError(f'worker preflight: provider "{provider}" has no usable credential for {model} (live-auth-unreadable: {error})') from error
        if isinstance(stored, dict) and isinstance(stored.get(provider), dict):
            entry = stored[provider]
    if entry is None:
        resolved = command_runner(["pi", "auth", "print-api-key", "--provider", provider], check=False, env=provider_preflight_environment(real_home))
        value = str(resolved.stdout or "").strip()
        if resolved.returncode != 0 or not value:
            detail = f"check={check_reason or 'not-ready'}" if check_reason else f"check=ready({auth_type})"
            raise DelegateError(f'worker preflight: provider "{provider}" has no usable credential for {model} ({detail}; print-api-key exit={resolved.returncode} {(resolved.stderr or "").strip()[:120]})')
        entry = {"type": "api_key", "key": value}
    destination = pi_agent_dir / "auth.json"
    return materialize_credential_file(destination, json.dumps({provider: entry}, indent=2, sort_keys=True) + "\n")


def materialize_credential_file(destination: Path, content: str) -> dict[str, str]:
    """Write one agent credential as a private regular file and record the invariant that must survive a refresh."""
    data = content.encode("utf-8")
    write_private_bytes(destination, data)
    try:
        parsed = json.loads(data.decode("utf-8"))
        key_set = json.dumps(sorted(parsed.keys())) if isinstance(parsed, dict) else "unparseable"
    except (UnicodeDecodeError, json.JSONDecodeError):
        key_set = "unparseable"
    return {
        "kind": "file",
        "link": str(destination),
        "keySet": key_set,
        "sha256": hashlib.sha256(data).hexdigest(),
        "mode": oct(destination.stat().st_mode & 0o777),
    }


def snapshot_codex_model(real_home: Path, destination: Path, model: str) -> dict[str, str] | None:
    env = {'HOME': str(real_home), 'PI_CODING_AGENT_DIR': str(provider_agent_dir(real_home))}
    if os.environ.get('PI_MODEL_CATALOG'):
        env['PI_MODEL_CATALOG'] = os.environ['PI_MODEL_CATALOG']
    try:
        result = subprocess.run([NODE, '--experimental-strip-types', str(SCRIPT_DIR / 'vm-provider.mjs'),
                                 '--resolve-codex', model], env=env, capture_output=True, check=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as error:
        raise DelegateError(f'[dispatch_precondition] Cannot resolve {model} in Pi AI or the Pi model catalog; check PI_MODEL_CATALOG') from error
    data = result.stdout.strip()
    if data == b'null':
        return None
    target = destination / 'models.json'
    write_private_bytes(target, data)
    return {'kind': 'snapshot', 'link': str(target), 'sha256': hashlib.sha256(data).hexdigest(), 'mode': '0o600'}


def copy_codex_token(source: Path, destination: Path) -> dict[str, str]:
    try:
        token = codex_oauth.access_for_dispatch(source)
    except Exception:
        # Never propagate OAuth response bodies, token values or network diagnostics.
        raise DelegateError('worker preflight: Codex OAuth renewal failed; run codex login') from None
    return materialize_credential_file(destination, json.dumps({'tokens': {'access_token': token}}))


def copy_runtime_file(source: Path, destination: Path, *, mutable_catalog: bool = False, tolerate_self_writes: bool = False, codex_trust_root: Path | None = None) -> dict[str, str]:
    """Copy private runtime data; only a provider catalog may refresh its contents.

    A snapshot marked ``selfWrites: tolerated`` (Claude's own JSON configuration, 2026-09-12 decision) may be
    rewritten by the agent inside the attempt: it must stay a private regular JSON object, and every change is
    recorded rather than refused. A snapshot marked ``selfWrites: codex-trust`` (Codex's config.toml, 2026-10-04
    decision) may gain project-trust entries for directories under ``codex_trust_root`` and nothing else; its
    pristine bytes are kept beside the attempt, outside the agent's home, for that comparison. All other
    snapshots keep exact bytes.
    """
    data = source.read_bytes()
    write_private_bytes(destination, data)
    record: dict[str, str] = {
        "kind": "catalog-cache" if mutable_catalog else "snapshot",
        "link": str(destination),
        "sha256": hashlib.sha256(data).hexdigest(),
        "mode": oct(destination.stat().st_mode & 0o777),
    }
    if tolerate_self_writes:
        try:
            parsed = json.loads(data.decode("utf-8"))
            key_set = json.dumps(sorted(parsed.keys())) if isinstance(parsed, dict) else "unparseable"
        except (UnicodeDecodeError, json.JSONDecodeError):
            key_set = "unparseable"
        record["selfWrites"] = "tolerated"
        record["keySet"] = key_set
    if codex_trust_root is not None:
        pristine = codex_trust_root / f"{destination.name}.pristine"
        write_private_bytes(pristine, data)
        record["selfWrites"] = "codex-trust"
        record["trustRoot"] = str(codex_trust_root)
        record["pristine"] = str(pristine)
    return record


def codex_trust_additions(original: str, observed: str, trust_root: str) -> list[str]:
    """The project-trust entries Codex added for directories inside ``trust_root``.

    Codex records `[projects."<cwd>"]` in its config.toml for each new working directory, and every attempt runs
    in a fresh AgentFS mount. Raises DelegateError for any other difference: a file that no longer parses, a change
    outside `projects`, a changed or removed existing entry, or an entry for a directory outside the attempt.
    """
    try:
        before = tomllib.loads(original)
        after = tomllib.loads(observed)
    except tomllib.TOMLDecodeError as error:
        raise DelegateError(f"changed and is no longer valid TOML ({error})") from error
    before_projects = before.pop("projects", {})
    after_projects = after.pop("projects", {})
    if before != after or not isinstance(before_projects, dict) or not isinstance(after_projects, dict):
        raise DelegateError("changed outside its project trust entries")
    if any(after_projects.get(path) != entry for path, entry in before_projects.items()):
        raise DelegateError("changed an existing project entry")
    root = os.path.realpath(trust_root)
    added = sorted(path for path in after_projects if path not in before_projects)
    for path in added:
        resolved = os.path.realpath(path)
        if resolved != root and not resolved.startswith(root + os.sep):
            raise DelegateError(f"trusts a directory outside the attempt: {path}")
    return added


def provider_runtime_environment(attempt_dir: Path, acpx_home: Path, real_home: Path, selected_model: str = "", command_runner: Any = run, thinking: str | None = None) -> tuple[dict[str, str], list[dict[str, str]]]:
    """Build private credentials, frozen configuration and a refreshable provider catalog."""
    if not selected_model:
        raise DelegateError("provider runtime environment requires the frozen selected model")
    providers = attempt_dir / "providers"
    pi_agent_dir = providers / "pi-agent"
    codex_home = providers / "codex"
    claude_home = providers / "claude"
    pi_agent_dir.mkdir(parents=True, mode=0o700)
    codex_home.mkdir(parents=True, mode=0o700)
    claude_home.mkdir(parents=True, mode=0o700)
    agent = agent_for_model(selected_model)
    provider = provider_from_model(selected_model)
    preflight_agent_credentials(agent, provider, selected_model, real_home, command_runner=command_runner)
    links: list[dict[str, str]] = []
    if agent == "pi":
        links.append(materialize_pi_credentials(pi_agent_dir, real_home, provider, selected_model, command_runner=command_runner))
    elif agent == "codex":
        model_snapshot = snapshot_codex_model(real_home, pi_agent_dir, selected_model)
        if model_snapshot:
            links.append(model_snapshot)
        codex_auth = Path(os.environ.get("CODEX_HOME") or (real_home / ".codex")) / "auth.json"
        links.append(copy_codex_token(codex_auth, codex_home / "auth.json"))
    configuration = {
        "pi": (
            (real_home / ".pi" / "agent" / "models.json", pi_agent_dir / "models.json"),
            (real_home / ".pi" / "agent" / "models-store.json", pi_agent_dir / "models-store.json"),
            (real_home / ".pi" / "agent" / "model-routing.jsonc", pi_agent_dir / "model-routing.jsonc"),
        ),
        "codex": (),
        "claude": (),
    }
    for source, destination in configuration[agent]:
        if source.exists():
            links.append(copy_runtime_file(
                source, destination,
                mutable_catalog=agent == "pi" and destination.name == "models-store.json",
                tolerate_self_writes=agent == "claude",
                codex_trust_root=attempt_dir if agent == "codex" and destination.name == "config.toml" else None,
            ))
    claude_token_link: Path | None = None
    if agent == 'claude':
        headers = snapshot_claude_headers(real_home, pi_agent_dir)
        # This private filename is excluded from startup and configuration evidence.
        claude_token_link = claude_home / 'setup-token'
        data = claude_access_token(real_home, claude_home, command_runner).encode('ascii')
        write_private_bytes(claude_token_link, data)
        links.append({'kind': 'snapshot', 'link': str(claude_token_link),
                      'sha256': hashlib.sha256(data).hexdigest(), 'mode': '0o600'})
        if headers:
            links.append(headers)
    write_private(pi_agent_dir / "settings.json", json.dumps(worker_pi_settings(real_home, thinking), indent=2, sort_keys=True) + "\n")
    environment = {
        "PI_CODING_AGENT_DIR": str(pi_agent_dir),
        "CODEX_HOME": str(codex_home),
        "CLAUDE_CONFIG_DIR": str(claude_home),
    }
    if claude_token_link:
        environment["WAVE_PRIVATE_CLAUDE_ACCESS"] = str(claude_token_link)
    return environment, links


# pi keeps each working directory's sessions in one directory named `--<cwd with "/" replaced by "-">--`, which
# must fit the 255-byte filename limit; at 253 characters pi exits on ENAMETOOLONG before ACPX can open a session.
PI_SESSION_DIRECTORY_NAME_MAX = 255
PI_WORKING_DIRECTORY_MAX = PI_SESSION_DIRECTORY_NAME_MAX - 3


def worker_cwd_precondition(agent: str, agentfs_home: Path, session_name: str) -> str | None:
    """The refusal for a pi worker whose AgentFS working directory pi could not open, or None when it fits.

    Only pi's limit was measured (2026-10-04); Codex and Claude are not refused.
    """
    if agent != "pi":
        return None
    cwd = agentfs_home.resolve() / ".agentfs" / "run" / session_name / "mnt"
    length = len(str(cwd))
    if length <= PI_WORKING_DIRECTORY_MAX:
        return None
    return (
        f"[dispatch_precondition] the worker's AgentFS working directory would be {length} characters; pi can open at most "
        f"{PI_WORKING_DIRECTORY_MAX}, because it names a session directory after it and that name must fit "
        f"{PI_SESSION_DIRECTORY_NAME_MAX} bytes. Remedy: point DELEGATE_GRAPH_DB at a graph home whose path is at least "
        f"{length - PI_WORKING_DIRECTORY_MAX} characters shorter, then resolve this operation with retry, or abort the run."
    )


def private_tool_path(scratch: Path, search_path: str) -> str:
    """Wrap only installed launch tools; never resolve a relative PATH against the supervisor cwd."""
    wrappers = scratch / "bin"
    wrappers.mkdir(mode=0o700)
    defaults = {
        "lint-imports": '''for arg do
    case "$arg" in --cache-dir|--cache-dir=*|--no-cache) exec "$tool" "$@" ;; esac
done
set -- --no-cache "$@"
''',
        "coverage": '''if [ "${1-}" = xml ]; then
    shift
    set -- xml -o "${COVERAGE_XML:?}" "$@"
fi
''',
    }
    for name, options in defaults.items():
        executable = shutil.which(name, path=search_path)
        if not executable or not os.path.isabs(executable):
            continue
        wrapper = wrappers / name
        write_private(wrapper, f"#!/bin/sh\ntool={shlex.quote(executable)}\n" + options + 'exec "$tool" "$@"\n')
        wrapper.chmod(0o700)
    return str(wrappers) + os.pathsep + search_path


def required_vm_images(args: argparse.Namespace) -> str:
    images = getattr(args, 'vm_images', None)
    if images is None:
        images = os.environ.get('PI_WAVE_VM_IMAGES')
    if images is None:
        cache = Path.home() / '.cache' / 'pi-agent-wave'
        if not all((cache / name).is_file() for name in ('Image', 'noble-server-cloudimg-arm64-root.tar.xz')):
            raise DelegateError(f'[dispatch_precondition] Install the pinned kernel and root archive in {cache} or set PI_WAVE_VM_IMAGES; host execution is disabled')
        images = str(cache)
    if not images or not Path(images).is_absolute():
        raise DelegateError('[dispatch_precondition] PI_WAVE_VM_IMAGES must identify an absolute VM image directory; host execution is disabled')
    return images


def review_report_config(raw, run_id, operation_id, attempt_key, node, task_text):
    try:
        cfg = json.loads(raw) if isinstance(raw, str) else None
    except (ValueError, TypeError, RecursionError):
        cfg = None
    revision = cfg.get('revision') if isinstance(cfg, dict) else None
    binding = cfg.get('binding') if isinstance(cfg, dict) else None
    lines = task_text.splitlines()

    def has_binding_line():
        for line in lines:
            if line.startswith('Binding: '):
                try:
                    if json.loads(line[len('Binding: '):]) == binding:
                        return True
                except (ValueError, TypeError, RecursionError):
                    continue
        return False

    ok = (node == 'review' and isinstance(cfg, dict) and set(cfg) == {'revision', 'binding'}
          and isinstance(revision, str) and re.fullmatch(r'[0-9a-f]{64}', revision) is not None
          and isinstance(binding, list) and len(binding) == 7
          and binding[3] == run_id and binding[4] == operation_id and binding[5] == attempt_key and binding[6] == revision
          and has_binding_line() and f'REVISION: {revision}' in lines)
    if not ok:
        raise DelegateError('[dispatch_precondition] invalid VM review report context')
    return cfg


def prepare_acpx_attempt(
    run_dir: Path,
    args: argparse.Namespace,
    state: dict[str, Any],
    agent_name: str,
    model: str,
    task_file: Path,
    node: str,
    thinking: str | None = None,
) -> tuple[dict[str, Any], dict[str, str]]:
    vm_images = required_vm_images(args)
    result_contract = "runtime-v1"
    cwd = Path.cwd().resolve()
    real_home = Path(os.environ.get("HOME", str(Path.home()))).resolve()
    workspace_relative = "."
    run_id = args.run_id or state["run_label"]
    operation_id = args.operation_id or agent_name
    model_attempt = args.model_attempt
    transient_attempt = args.transient_attempt
    plan_result = run([
        NODE, "--experimental-strip-types", str(ACPX_PLAN),
        run_id, operation_id, args.role, str(model_attempt), str(transient_attempt),
        model, agent_name, "pending-tab", "pending-pane", ACTIVE_TRANSPORT,
    ]).stdout
    try:
        plan = json.loads(plan_result)
        agent = str(plan["agent"])
        session_name = str(plan["sessionName"])
    except (json.JSONDecodeError, KeyError) as error:
        raise DelegateError(f"invalid ACPX plan output: {error}") from error
    attempt_dir = run_dir / "acpx" / agent_name
    attempt_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    acpx_home = attempt_dir / "acpx-home"
    agentfs_home = attempt_dir / "broker-home"
    acpx_home.mkdir(mode=0o700)
    agentfs_home.mkdir(mode=0o700)
    review_revision = getattr(args, 'vm_review_revision', None)
    if (args.no_terminal != (review_revision is not None) or (review_revision is not None and (
            node != 'review' or args.access_mode != 'read-only' or not re.fullmatch('[a-f0-9]{64}', review_revision)
            or task_file.stat().st_size > 48000 or f'REVISION: {review_revision}' not in task_file.read_text().splitlines()))):
        raise DelegateError('[dispatch_precondition] invalid VM evidence-only review')
    raw_review_report = getattr(args, 'vm_review_report', None)
    review_report = None
    if raw_review_report is not None:
        task_text = task_file.read_text(encoding='utf-8') if task_file.stat().st_size <= 48000 else ''
        review_report = review_report_config(raw_review_report, getattr(args, 'run_id', None),
                                             getattr(args, 'operation_id', None), plan['attemptKey'], node, task_text)
    workspace_mode = getattr(args, 'workspace_mode', None) or 'repository'
    operations = getattr(args, 'vm_operations', False)
    if workspace_mode == 'home' and (not cwd.is_relative_to(real_home) or cwd == real_home
            or any(part.startswith('.') for part in cwd.relative_to(real_home).parts)):
        raise DelegateError('[dispatch_precondition] VM home requires a dedicated non-hidden subdirectory')
    services = parsed_host_services(getattr(args, 'host_services_json', None))
    if (ACTIVE_TRANSPORT != 'headless' or agent != agent_for_model(model) or workspace_mode not in ('repository', 'home')
            or (services and args.no_terminal) or bool(args.command_json) != (node == 'source_search')
            or (node == 'source_search' and not operations) or (operations and node not in ('source_search', 'thinker_synthesize', 'audit'))):
        raise DelegateError('[dispatch_precondition] unsupported VM worker configuration')
    provider_environment, provider_links = provider_runtime_environment(attempt_dir, acpx_home, real_home, model, thinking=thinking)
    prompt_file = attempt_dir / "prompt.md"
    read_only = args.access_mode == "read-only" if args.access_mode is not None else node not in {"implement", "source_search"}
    prompt = task_file.read_text(encoding='utf-8') + '\n'
    if args.no_terminal:
        prompt += 'Terminal capability is disabled. Report only static findings from the supplied evidence.\n'
    verdicts = RUNTIME_VERDICT_NODES.get(node)
    if verdicts:
        prompt += 'Set the submit_review verdict field; Wave appends the VERDICT line. Allowed values: ' + ', '.join(verdicts) + '.\n'
    write_private(prompt_file, prompt)
    config_path = attempt_dir / "worker-config.json"
    result_path = attempt_dir / "worker-result.json"
    stdout_path = attempt_dir / "worker.stdout.ndjson"
    stderr_path = attempt_dir / "worker.stderr.txt"
    acpx_executable = shutil.which("acpx") or "acpx"
    node_executable = shutil.which("node") or NODE
    config = {
        "schemaVersion": 1,
        "acpxExecutable": acpx_executable,
        "agent": agent,
        "selectedModel": model,
        "sessionName": session_name,
        "workspaceRelative": workspace_relative,
        "node": node,
        "verdicts": verdicts,
        "claudeTokenFile": provider_environment.get("WAVE_PRIVATE_CLAUDE_ACCESS"),
        "acpxHome": str(acpx_home),
        "mode": "prompt",
        "promptFile": str(prompt_file),
        "resultPath": str(result_path),
        "stdoutPath": str(stdout_path),
        "stderrPath": str(stderr_path),
        "timeoutSeconds": 3600,
        "hostReadOnly": read_only,
        "discardAllChanges": read_only,
        "noTerminal": args.no_terminal,
    }
    config["resultContract"] = result_contract
    config["attemptKey"] = plan["attemptKey"]
    if review_report is not None:
        config["reviewReport"] = review_report
    if getattr(args, 'vm_submission_verification', False):
        config["submissionVerification"] = True
    read_policy = parse_vm_read_budget(getattr(args, 'vm_read_budget', None))
    if read_policy is not None:
        config["readPolicy"] = read_policy
    write_private(config_path, json.dumps(config, indent=2, sort_keys=True) + "\n")
    launcher = attempt_dir / "launch-acpx.sh"
    # Only vm_dispatch.configure may create this launcher, after checking the images.
    cancel_config = attempt_dir / "cancel-config.json"
    write_private(cancel_config, json.dumps({ "schemaVersion": 1, "acpxExecutable": acpx_executable, "agent": agent, "sessionName": session_name, "recordId": session_name, "attemptKey": plan["attemptKey"], "cwd": str(attempt_dir / 'broker'), "acpxHome": str(acpx_home), "timeoutSeconds": 30 }, indent=2, sort_keys=True) + "\n")
    cancel_launcher = attempt_dir / "cancel-acpx.sh"
    cancel_text = "#!/bin/sh\nPI_ACPX_CANCEL_CONFIG=" + shlex.quote(str(cancel_config)) + " exec " + " ".join([shlex.quote(node_executable), "--experimental-strip-types", shlex.quote(str(ACPX_CANCEL))]) + "\n"
    write_private(cancel_launcher, cancel_text)
    cancel_launcher.chmod(0o700)
    owned_paths = parsed_owned_paths(args.owned_paths_json, cwd)
    ignored_paths = parsed_ignored_paths(getattr(args, "ignored_paths_json", None), cwd)
    path_parts = [str(Path(node_executable).parent), str(Path(acpx_executable).parent)]
    path_parts.append(os.environ.get('PATH', ''))
    environment = {
        "PI_ACPX_CONFIG": str(config_path),
        "HOME": str(agentfs_home),
        "PATH": os.pathsep.join(path_parts),
        **provider_environment,
        # Read-only review/test/audit checks import workspace modules; without this they write
        # __pycache__ into the tree and trip vm_broker.audit_check's read-only invariant.
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    if not read_only:
        scratch = attempt_dir / "python-tools"
        scratch.mkdir(mode=0o700)
        # Coverage's late overlay preserves project discovery and CLI -o, including for python -m coverage.
        coverage_defaults = scratch / "coverage.ini"
        write_private(coverage_defaults, "[xml]\noutput = ${COVERAGE_XML}\n")
        environment.update(
            COVERAGE_FORCE_CONFIG=str(coverage_defaults),
            PATH=private_tool_path(scratch, environment["PATH"]),
            PYTHONDONTWRITEBYTECODE="1", PYTHONPYCACHEPREFIX=str(scratch / "bytecode"),
            RUFF_NO_CACHE="true",
            MYPY_CACHE_DIR=str(scratch / "mypy"), IMPORT_LINTER_CACHE_DIR=str(scratch / "imports"),
            COVERAGE_FILE=str(scratch / ".coverage"), COVERAGE_XML=str(scratch / "coverage.xml"),
        )
    # The original registration columns require a session and a database for each attempt.
    agentfs_db_path = attempt_dir / 'vm.db'
    base_revision = 'vm-create-only' if operations or workspace_mode == 'home' else (
        review_revision or run(['git', '-C', str(cwd), 'rev-parse', 'HEAD'], check=False).stdout.strip())
    resource = {
        "execution": "acpx-vm",
        "result_contract": result_contract,
        "base_dir": str(cwd),
        "base_revision": base_revision or None,
        "workspace_mode": workspace_mode,
        "checkpoint_path": operational_checkpoint_path(args.command_json, cwd),
        "owned_paths": owned_paths,
        "ignored_paths": ignored_paths,
        "read_only": read_only,
        "run_id": run_id,
        "operation_id": operation_id,
        "acp_agent": agent,
        "acpx_session": session_name,
        "acpx_record_id": session_name,
        "acpx_attempt_key": plan["attemptKey"],
        "attempt_identity": plan,
        "agentfs_session": session_name,
        "agentfs_home": str(agentfs_home),
        "acpx_home": str(acpx_home),
        "agentfs_db_path": str(agentfs_db_path),
        "attempt_dir": str(attempt_dir),
        "worker_config": str(config_path),
        "worker_result": str(result_path),
        "worker_launcher": str(launcher),
        "worker_environment": environment.copy(),
        "acpx_cancel_script": str(cancel_launcher),
        "acpx_cancel_config": str(cancel_config),
        "prompt_file": str(prompt_file),
        "owned_paths": owned_paths,
        "sandbox_base": str(cwd),
        "workspace_relative": workspace_relative,
        "provider_links": provider_links,
        "transient_attempt": transient_attempt,
        "host_services": services, "host_services_root": None, "service_launcher": None,
    }
    from vm_dispatch import configure, load_inputs
    try:
        build = run_dir / 'vm-build.json'
        if build.exists():
            resource['vm_build'] = json.loads(build.read_bytes())
        projection = run_dir / 'vm-applied.json'
        applied = json.loads(projection.read_bytes()) if projection.exists() else None
        inputs, readable = load_inputs(run_dir / 'vm-inputs.json')
        if args.command_json:
            resource['vm_command'] = json.loads(args.command_json)
        if getattr(args, 'vm_generation', None) is not None:
            resource['vm_generation'] = args.vm_generation
        if getattr(args, 'workspace_tools', False):
            resource['workspace_tools'] = True
        if getattr(args, 'vm_nat', False):
            resource['vm_nat'] = True
            if getattr(args, 'vm_dns', None):
                from ipaddress import IPv4Address
                resource['vm_dns'] = str(IPv4Address(args.vm_dns))
        workflow_file = run_dir / 'vm-workflow.json'
        if workflow_file.exists():
            config['workflow'] = json.loads(workflow_file.read_bytes())
            if 'pagesDigest' in config['workflow']:
                config['workflowPages'] = (run_dir / 'workflow-pages.json').read_bytes()
            if 'skillsDigest' in config['workflow']:
                config['workflowSkills'] = (run_dir / 'workflow-skills.json').read_bytes()
        configure(resource, config, vm_images, thinking, node_executable, applied=applied, inputs=inputs,
                  readable_inputs=readable)
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise DelegateError(f'[dispatch_precondition] VM preparation refused: {error}') from error
    return resource, environment


def first_launcher(resource: dict[str, Any]) -> str:
    """The script the worker's first launch runs: beside its host services when any are attached."""
    return str(resource.get("service_launcher") or resource["worker_launcher"])


def launch_headless_worker(resource: dict[str, Any], environment: dict[str, str]) -> int:
    # A headless worker has no pane, so the supervisor publishes its stdout live. Binding is probed here,
    # before the launch, so an unavailable loopback is a named blocker rather than a worker that starts
    # and then cannot be watched.
    probe_stream_endpoint()
    process = subprocess.Popen([
        sys.executable, str(HEADLESS_SUPERVISOR),
        "--launcher", first_launcher(resource),
        "--cwd", str(resource["sandbox_base"]),
        "--stdout", str(resource["headless_stdout"]),
        "--stderr", str(resource["headless_stderr"]),
        "--status", str(resource["headless_status"]),
        "--stream-token", str(resource["stream_token"]),
        "--stream-endpoint", str(resource["stream_endpoint"]),
    ], cwd=Path(str(resource["sandbox_base"])), env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    if resource.get("vm_request"):
        from diag_emit import supervisor_event
        supervisor_event(resource, "attempt.launch", "Headless VM worker launched under supervisor.", {"pid": process.pid})
    return process.pid


def parse_vm_read_budget(value):
    if value is None:
        return None
    if isinstance(value, bool):
        raise DelegateError('--vm-read-budget must be an integer byte budget')
    try:
        budget = int(str(value).strip())
    except (TypeError, ValueError) as error:
        raise DelegateError('--vm-read-budget must be an integer byte budget') from error
    if not (16_384 <= budget <= 4_194_304):
        raise DelegateError('--vm-read-budget must be between 16384 and 4194304 bytes')
    return {"version": 1, "repositoryBytes": budget}


def command_start(args: argparse.Namespace) -> None:
    required_vm_images(args)
    if using_herdr():
        raise DelegateError('[dispatch_precondition] VM execution requires headless transport')
    require_worker_runtime()
    run_dir = require_run_dir(args.run_dir)
    route = frozen_route(args)

    task_value = args.task_file_option or args.task_file
    # An exact lock may omit the tier selector, in which case the single positional path is the task file.
    if args.model and not task_value and args.selector:
        task_value = args.selector
    if not task_value:
        raise DelegateError("start requires a task file")
    task_file = Path(task_value)
    if not task_file.is_file():
        raise DelegateError(f"delegate task file does not exist: {task_file}")
    task_mode = task_file.stat().st_mode & 0o777
    if task_mode != 0o600:
        raise DelegateError(
            f"delegate task file mode is {task_mode:o}, expected 600: {task_file}"
        )

    node = args.node or ROLE_NODES.get(args.role.lower())
    if not node:
        raise DelegateError(f"start requires --node for role {args.role!r}")
    role_slug = slugify(args.role)
    state = read_state(run_dir)
    run_slug = str(state["run_slug"])
    ordinal = 1 + sum(1 for resource in state["resources"] if resource["role"] == args.role)
    role_label = args.role if ordinal == 1 else f"{args.role}-{ordinal}"
    agent_name = f"dg_{run_slug[:8]}_{role_slug[:9]}_{secrets.token_hex(4)}"
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", agent_name):
        raise DelegateError(f"generated invalid Herdr agent name: {agent_name}")

    chain = route["chain"]
    selected_model = chain[0]
    first_label = (
        f"{state['run_label']}: {role_label} [{route['policy']}] "
        f"@ {selected_model.rsplit('/', 1)[-1]}"
    )
    acpx_resource, runtime_environment = prepare_acpx_attempt(
        run_dir, args, state, agent_name, selected_model, task_file, node, thinking=route["thinking"]
    )
    environment = delegation_environment(route, args.role, first_label, selected_model)
    environment.update(runtime_environment)
    if using_herdr():
        tab_result = run(
            tab_create_argv(
                os.environ["HERDR_WORKSPACE_ID"], str(acpx_resource["sandbox_base"]), first_label, environment
            )
        ).stdout
        tab_id = str(json_path(tab_result, "result", "tab", "tab_id"))
        pane_id = str(json_path(tab_result, "result", "root_pane", "pane_id"))
        final_plan_result = run([
            NODE, "--experimental-strip-types", str(ACPX_PLAN),
            str(acpx_resource["run_id"]), str(acpx_resource["operation_id"]), args.role,
            str(args.model_attempt), str(args.transient_attempt), selected_model, agent_name, tab_id, pane_id, "herdr",
        ]).stdout
        try:
            final_plan = json.loads(final_plan_result)
        except json.JSONDecodeError as error:
            raise DelegateError(f"invalid final ACPX identity: {error}") from error
        if final_plan.get("sessionName") != acpx_resource["acpx_session"] or final_plan.get("agent") != acpx_resource["acp_agent"]:
            raise DelegateError("final ACPX identity changed after Herdr binding")
    else:
        tab_id = None
        pane_id = None
        final_plan = acpx_resource["attempt_identity"]

    resource = {
        "run_dir": str(run_dir),
        "agent": agent_name,
        "transport": ACTIVE_TRANSPORT,
        "pane": pane_id,
        "worker_pid": None,
        "stream_token": str(run_dir / f"headless-{slugify(agent_name)}.stream-token"),
        "stream_endpoint": str(run_dir / f"headless-{slugify(agent_name)}.stream-endpoint.json"),
        "headless_stdout": str(run_dir / f"headless-{slugify(agent_name)}.stdout"),
        "headless_stderr": str(run_dir / f"headless-{slugify(agent_name)}.stderr"),
        "headless_status": str(run_dir / f"headless-{slugify(agent_name)}.status.json"),
        "role": args.role,
        "node": node,
        "role_label": role_label,
        "tab": tab_id,
        "policy": route["policy"],
        "policy_digest": route["policy_digest"],
        "tier": route["tier"],
        "model": selected_model,
        "model_attempt": args.model_attempt,
        "chain": chain,
        "chain_length": len(chain),
        "fallback_reason": args.fallback_reason,
        "model_lock_reason": route["lock_reason"],
        **acpx_resource,
        "attempt_identity": final_plan,
    }
    mutate_state(run_dir, lambda current: current["resources"].append(resource))

    try:
        if using_herdr():
            run([
                "herdr", "pane", "report-agent", str(pane_id),
                "--source", "pi-agent-wave-acpx", "--agent", agent_name,
                "--state", "working", "--message", f"ACPX {resource['acp_agent']} session {resource['acpx_session']}",
                "--seq", "1", "--agent-session-id", resource["acpx_session"],
                "--agent-session-path", resource["worker_config"],
            ])
            run(["herdr", "pane", "run", str(pane_id), first_launcher(resource)])
        else:
            worker_pid = launch_headless_worker(resource, environment)
            resource["worker_pid"] = worker_pid
            def record_pid(current: dict[str, Any]) -> None:
                for owned in current["resources"]:
                    if owned.get("agent") == agent_name:
                        owned["worker_pid"] = worker_pid
                        return
                raise DelegateError(f"unknown headless worker {agent_name}")
            mutate_state(run_dir, record_pid)
    except Exception:
        if using_herdr():
            try:
                close_created_tab(run_dir, str(tab_id))
            except Exception as cleanup_error:
                print(f"failed to clean up tab {tab_id}: {cleanup_error}", file=sys.stderr)
        raise

    print(
        json.dumps(
            {
                "agent": agent_name,
                "transport": ACTIVE_TRANSPORT,
                "policy": route["policy"],
                "policy-digest": route["policy_digest"],
                "tier": route["tier"],
                "model": selected_model,
                "model-attempt": args.model_attempt,
                "chain-length": len(chain),
                "fallback-reason": args.fallback_reason,
                "model-lock-reason": route["lock_reason"],
                "acp-agent": resource["acp_agent"],
                "acpx-session": resource["acpx_session"],
                "acpx-attempt-key": resource["acpx_attempt_key"],
                "acpx-cancel-script": resource["acpx_cancel_script"],
                "agentfs-session": resource["agentfs_session"],
                "agentfs-db": resource["agentfs_db_path"],
                "attempt-identity": resource["attempt_identity"],
                "pane": pane_id,
                "tab": tab_id,
            },
            sort_keys=True,
        )
    )


def owned_resource(run_dir: Path, agent_name: str) -> dict[str, Any]:
    resources = [
        resource
        for resource in read_state(run_dir)["resources"]
        if resource["agent"] == agent_name
    ]
    if not resources:
        raise DelegateError(f"agent is not owned by this run: {agent_name}")
    return resources[-1]


def close_settled_tab(
    run_dir: Path,
    resource: dict[str, Any],
    primary_error: DelegateError | None = None,
) -> None:
    if not using_herdr():
        if primary_error is not None:
            raise primary_error
        return
    try:
        close_created_tab(run_dir, resource["tab"])
    except DelegateError as close_error:
        if primary_error is not None:
            raise DelegateError(
                f"{primary_error}\nfailed to close settled worker tab: {close_error}"
            ) from close_error
        raise
    if primary_error is not None:
        raise primary_error


ACPX_PERMISSION_DENIED_EXIT = 5  # acpx EXIT_CODES.PERMISSION_DENIED
APPROVAL_BLOCK_TEXT = re.compile(
    r"permission[_ \-]?denied|permission (?:request )?(?:denied|cancelled)"
    r"|permission denied for (?:terminal|fs|tool)"
    r"|denied (?:by|before) [^,.;\n]*(?:approval|permission)",
    re.IGNORECASE,
)


def is_approval_block(result: dict[str, Any]) -> bool:
    """True when the worker result reports a denied authorization rather than a runtime fault."""
    if result.get("permissionDenied") is True:
        return True
    if str(result.get("status", "")).lower() in ("permission_denied", "access_denied"):
        return True
    return result.get("processExitCode") == ACPX_PERMISSION_DENIED_EXIT


WORKER_EXIT_TIMEOUT_MS = os.environ.get("PI_DELEGATE_WORKER_EXIT_TIMEOUT_MS", "30000")


def wait_for_worker_exit(resource: dict[str, Any], timeout_ms: int | None = None) -> dict[str, Any]:
    """Waits, bounded, for the headless worker process to exit after its result file appears.

    worker-result.json is written before the AgentFS server and acpx child have finished tearing
    down, so auditing on file presence alone can read a delta that is still being flushed.
    """
    worker_pid = resource.get("worker_pid")
    started = time.monotonic()
    if using_herdr() or not isinstance(worker_pid, int):
        observation = {"pid": worker_pid if isinstance(worker_pid, int) else None, "exited": None, "waitedMs": 0}
        resource["worker_exit"] = observation
        return observation
    budget = (int(WORKER_EXIT_TIMEOUT_MS) if timeout_ms is None else timeout_ms) / 1000
    deadline = started + budget

    def exited_now() -> bool:
        # `start` and `wait` normally run as separate processes, so the worker is not our child; when
        # it is (same-process callers, tests), reap it so a zombie is not mistaken for a live worker.
        try:
            reaped, _ = os.waitpid(worker_pid, os.WNOHANG)
            if reaped == worker_pid:
                return True
        except ChildProcessError:
            pass
        return not process_alive(worker_pid)

    exited = exited_now()
    while not exited and time.monotonic() < deadline:
        time.sleep(0.05)
        exited = exited_now()
    observation = {"pid": worker_pid, "exited": exited, "waitedMs": int((time.monotonic() - started) * 1000)}
    resource["worker_exit"] = observation
    if not exited:
        raise DelegateError(f"ACPX worker result present but worker process {worker_pid} did not exit within {int(budget * 1000)}ms")
    return observation


def herdr_agent_registered(pane_id: str) -> bool:
    """Whether Herdr still has an agent on the worker's pane.

    The probe takes the PANE id, not the reported agent name: `herdr agent get` resolves
    pane refs only, and answers `agent_not_found` for a name that is alive and `working`
    in `herdr agent list`. Querying by name killed every worker about five seconds after
    dispatch (run_daaa5712, 2026-09-20).

    False only when Herdr positively reports no agent on that pane; an unreadable answer
    is not evidence of absence and keeps the wait going, because WAIT_TIMEOUT_MS and the
    attempt-directory check already bound it. The reported agent name is deliberately not
    compared: Herdr's own screen detection may relabel a live pane.
    """
    probe = run(["herdr", "agent", "get", pane_id], check=False)
    try:
        return json_path(probe.stdout or probe.stderr, "error", "code") != "agent_not_found"
    except (ValueError, KeyError, TypeError):
        return True


def worker_process_present(resource: dict[str, Any]) -> bool | None:
    """Whether any process carries the attempt's AgentFS session or attempt directory, the markers
    lib/liveness.ts:workerLiveness uses; None when the process table cannot be read, which is not
    evidence of absence."""
    markers = [str(marker) for marker in (resource.get("agentfs_session"), resource.get("attempt_dir")) if marker]
    if not markers:
        return None
    table = run(["ps", "-axo", "command="], check=False)
    if table.returncode != 0:
        return None
    return any(marker in line for line in (table.stdout or "").splitlines() for marker in markers)


def wait_for_settled_agent(run_dir: Path, resource: dict[str, Any], timeout_ms: int | None = None) -> None:
    agent_name = str(resource["agent"])
    if resource.get("execution") in ("acpx-agentfs", "acpx-vm"):
        result_path = Path(str(resource["worker_result"]))
        attempt_dir = Path(str(resource.get("attempt_dir", "")))
        deadline = time.monotonic() + ((int(WAIT_TIMEOUT_MS) if timeout_ms is None else timeout_ms) / 1000)
        next_liveness_probe = time.monotonic() + HERDR_LIVENESS_INTERVAL_S
        process_checks_from = time.monotonic() + WORKER_LAUNCH_GRACE_S
        while time.monotonic() < deadline and not result_path.exists():
            worker_pid = resource.get("worker_pid")
            if not using_herdr() and isinstance(worker_pid, int) and not process_alive(worker_pid):
                diagnostic_paths = [Path(str(resource.get("headless_stdout", ""))), Path(str(resource.get("headless_stderr", "")))]
                diagnostic = "\n".join(path.read_text(encoding="utf-8").strip() for path in diagnostic_paths if path.exists()).strip() or "no diagnostic output"
                raise DelegateError(f"headless worker exited before result: {diagnostic[-2000:]}")
            if using_herdr():
                # A Herdr worker has no pid to watch; its teardown is visible as the attempt directory
                # disappearing (abort_acpx_attempt removes it), Herdr forgetting the agent, or no process
                # carrying the attempt's markers any more.
                if str(attempt_dir) and not attempt_dir.exists():
                    raise DelegateError(f"Herdr worker attempt directory removed before result: {attempt_dir}")
                pane_id = str(resource.get("pane", ""))
                if pane_id and time.monotonic() >= next_liveness_probe:
                    next_liveness_probe = time.monotonic() + HERDR_LIVENESS_INTERVAL_S
                    if not herdr_agent_registered(pane_id):
                        raise DelegateError(
                            f"Herdr worker no longer registered before result: {agent_name} on pane {pane_id}"
                        )
                    # A pane outlives a worker that died early (its shell returns to the prompt and Herdr
                    # keeps reporting the agent), so the process table is asked as well.
                    if time.monotonic() >= process_checks_from and worker_process_present(resource) is False and not result_path.exists():
                        raise DelegateError(f"Herdr worker process gone before result: {agent_name}")
            time.sleep(0.1)
        if not result_path.exists():
            raise DelegateError(f"ACPX worker result timed out: {result_path}")
        wait_for_worker_exit(resource)
        try:
            result = json.loads(result_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise DelegateError(f"invalid ACPX worker result: {error}") from error
        resource["worker_observation"] = result
        if result.get("schemaVersion") == 2 and result.get("resultContract") == "runtime-v1":
            # The runtime worker records its process outcome durably; settlement reads it and no
            # terminal event, exit code or report is interpreted here.
            return
        exit_code = result.get("processExitCode")
        terminal = result.get("terminal")
        terminal_kind = terminal.get("kind") if isinstance(terminal, dict) else None
        state = "idle" if exit_code == 0 and terminal_kind == "completed" else "blocked"
        if using_herdr():
            run([
                "herdr", "pane", "report-agent", str(resource["pane"]),
                "--source", "pi-agent-wave-acpx", "--agent", agent_name,
                "--state", state, "--message", f"ACPX terminal {terminal_kind or 'missing'}",
                "--seq", "2",
            ])
        if exit_code != 0 or terminal_kind != "completed":
            if is_approval_block(result):
                raise DelegateError(
                    f"worker approval block: permission_denied exit={exit_code} terminal={terminal_kind}; "
                    "the authorized command was denied before execution, so a retry replays the same denial"
                )
            raise DelegateError(f"ACPX worker failed: exit={exit_code} terminal={terminal_kind}")
        return
    # A pane's agent status stays `working` for a whole turn, so it is never a settle signal.
    raise DelegateError(f"unsupported worker resource {agent_name}: settlement waits only on an ACPX worker result file")





def run_acpx_again(resource: dict[str, Any], prompt: str | None, mode: str, suffix: str) -> dict[str, Any]:
    if mode != 'close' or prompt is not None:
        raise DelegateError('only structured close may reopen a worker launcher')
    config_path = Path(str(resource["worker_config"]))
    config = json.loads(config_path.read_text(encoding="utf-8"))
    if prompt is not None:
        write_private(Path(str(resource["prompt_file"])), prompt + "\n")
    attempt_dir = Path(str(resource["attempt_dir"]))
    result_path = attempt_dir / f"worker-{suffix}-result.json"
    config.update({
        "mode": mode,
        "resultPath": str(result_path),
        "stdoutPath": str(attempt_dir / f"worker-{suffix}.stdout.ndjson"),
        "stderrPath": str(attempt_dir / f"worker-{suffix}.stderr.txt"),
    })
    write_private(config_path, json.dumps(config, indent=2, sort_keys=True) + "\n")
    result_path.unlink(missing_ok=True)
    resource["worker_result"] = str(result_path)
    if using_herdr():
        run([
            "herdr", "pane", "report-agent", str(resource["pane"]),
            "--source", "pi-agent-wave-acpx", "--agent", str(resource["agent"]),
            "--state", "working", "--message", f"ACPX {mode} {resource['acpx_session']}",
            "--seq", "2",
        ])
        run(["herdr", "pane", "run", str(resource["pane"]), str(resource["worker_launcher"])])
    else:
        repeat_environment = { **os.environ, **resource.get("worker_environment", {}), "PI_ACPX_CONFIG": str(config_path) }
        run([str(resource["worker_launcher"])], env=repeat_environment)
    deadline = time.monotonic() + (int(WAIT_TIMEOUT_MS) / 1000)
    while time.monotonic() < deadline and not result_path.exists():
        time.sleep(0.1)
    if not result_path.exists():
        raise DelegateError(f"ACPX {mode} result timed out: {result_path}")
    try:
        return json.loads(result_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise DelegateError(f"invalid ACPX {mode} result: {error}") from error


def snapshot_agentfs_db(resource: dict[str, Any], timeout_ms: int = 30000) -> Path:
    """Create one consistent SQLite backup or refuse export; never copy live sidecars."""
    source = Path(str(resource["agentfs_db_path"]))
    snapshot_dir = Path(str(resource["attempt_dir"])) / "agentfs-snapshot"
    snapshot_dir.mkdir(mode=0o700, exist_ok=True)
    snapshot_dir.chmod(0o700)
    snapshot = snapshot_dir / "delta.db"
    for suffix in ("", "-wal", "-shm"):
        Path(str(snapshot) + suffix).unlink(missing_ok=True)
    deadline = time.monotonic() + timeout_ms / 1000

    def progress(status: int, remaining: int, total: int) -> None:
        if time.monotonic() >= deadline:
            raise sqlite3.OperationalError(f"backup timed out after {timeout_ms}ms")

    try:
        write_private_bytes(snapshot, b"")
        source_connection = sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True, timeout=timeout_ms / 1000)
        try:
            target_connection = sqlite3.connect(snapshot, timeout=timeout_ms / 1000)
            try:
                source_connection.backup(target_connection, pages=256, progress=progress, sleep=0.05)
                # The source WAL header is inherited; DELETE keeps the snapshot self-contained.
                target_connection.execute("PRAGMA journal_mode=DELETE")
            finally:
                target_connection.close()
        finally:
            source_connection.close()
        snapshot.chmod(0o600)
    except (sqlite3.Error, OSError) as error:
        resource["agentfs_snapshot"] = {"path": str(snapshot), "method": "failed", "backupError": str(error)}
        for suffix in ("", "-wal", "-shm"):
            Path(str(snapshot) + suffix).unlink(missing_ok=True)
        raise DelegateError(f"AgentFS snapshot failed: {error}") from error
    resource["agentfs_snapshot"] = {"path": str(snapshot), "method": "backup", "backupError": None}
    # The runtime settle configuration receives the snapshot path directly; the legacy export configuration it used to rewrite is gone.
    return snapshot



def verify_provider_links(resource: dict[str, Any]) -> bool:
    for item in resource.get("provider_links", []):
        link = Path(str(item["link"]))
        if item.get("kind", "symlink") in ("file", "snapshot", "catalog-cache"):
            label = {"snapshot": "runtime configuration snapshot", "file": "materialized provider credential", "catalog-cache": "runtime catalog cache"}[item["kind"]]
            if link.is_symlink():
                raise DelegateError(f"{label} became a symlink: {link}")
            if not link.is_file():
                raise DelegateError(f"{label} is missing: {link}")
            if oct(stat.S_IMODE(link.stat().st_mode)) != item["mode"]:
                raise DelegateError(f"{label} mode changed: {link}")
            if item["kind"] == "catalog-cache":
                continue
            if item["kind"] == "snapshot":
                data = link.read_bytes()
                observed_sha = hashlib.sha256(data).hexdigest()
                if item.get("selfWrites") == "codex-trust":
                    if observed_sha == item["sha256"]:
                        continue
                    try:
                        pristine = Path(str(item["pristine"])).read_text(encoding="utf-8")
                        added = codex_trust_additions(pristine, data.decode("utf-8"), str(item["trustRoot"]))
                    except (OSError, UnicodeDecodeError) as error:
                        raise DelegateError(f"{label} changed and cannot be compared: {link} ({type(error).__name__})") from error
                    except DelegateError as error:
                        raise DelegateError(f"{label} {error}: {link}") from error
                    resource.setdefault("configuration_self_writes", {})[link.name] = {
                        "name": link.name,
                        "addedKeys": [f'projects."{path}"' for path in added],
                        "removedKeys": [],
                        "contentChanged": True,
                        "expectedSha256": item["sha256"],
                        "observedSha256": observed_sha,
                    }
                    continue
                if item.get("selfWrites") != "tolerated":
                    if observed_sha != item["sha256"]:
                        raise DelegateError(f"{label} changed: {link}")
                    continue
                # Tolerated self-write (Claude rewrites its own settings.json / .claude.json during tool use):
                # the file must still be a JSON object; what changed is recorded, never refused.
                try:
                    observed = json.loads(data.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as error:
                    raise DelegateError(f"{label} changed and is no longer a JSON object: {link} ({type(error).__name__})") from error
                if not isinstance(observed, dict):
                    raise DelegateError(f"{label} changed and is no longer a JSON object: {link}")
                if observed_sha != item["sha256"]:
                    recorded_keys = set(json.loads(item["keySet"])) if item.get("keySet") not in (None, "unparseable") else set()
                    observed_keys = set(observed.keys())
                    self_writes = resource.setdefault("configuration_self_writes", {})
                    self_writes[link.name] = {
                        "name": link.name,
                        "addedKeys": sorted(observed_keys - recorded_keys),
                        "removedKeys": sorted(recorded_keys - observed_keys),
                        "contentChanged": True,
                        "expectedSha256": item["sha256"],
                        "observedSha256": observed_sha,
                    }
                continue
            # The byte hash is deliberately not compared for a JSON credential store: an agent refreshes
            # its own tokens by rewriting this private file inside the attempt, which is confined and
            # expected. What must not change is the store's shape. A non-JSON store keeps hash equality.
            recorded = str(item.get("keySet", "unparseable"))
            if recorded == "unparseable":
                if hashlib.sha256(link.read_bytes()).hexdigest() != item["sha256"]:
                    raise DelegateError(f"materialized provider credential changed: {link}")
                continue
            try:
                observed = json.loads(link.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as error:
                raise DelegateError(f"materialized provider credential is unreadable: {link} ({error})") from error
            observed_keys = json.dumps(sorted(observed.keys())) if isinstance(observed, dict) else "unparseable"
            if observed_keys != recorded:
                raise DelegateError(f"materialized provider credential key set changed: {link}")
            continue
        target = Path(str(item["target"]))
        if not link.is_symlink() or link.resolve() != target.resolve():
            raise DelegateError(f"provider credential link changed: {link}")
        if hashlib.sha256(target.read_bytes()).hexdigest() != item["sha256"]:
            raise DelegateError(f"provider credential target changed: {target}")
        if oct(target.stat().st_mode & 0o777) != item["mode"]:
            raise DelegateError(f"provider credential mode changed: {target}")
    return True


def observe_presentation_identity(resource: dict[str, Any]) -> dict[str, Any]:
    identity = resource.get("attempt_identity")
    presentation = identity.get("presentation") if isinstance(identity, dict) else None
    core_matches = isinstance(identity, dict) and all((
        identity.get("runId") == resource.get("run_id"),
        identity.get("operationId") == resource.get("operation_id"),
        identity.get("role") == resource.get("role"),
        identity.get("selectedModel") == resource.get("model"),
        identity.get("agent") == resource.get("acp_agent"),
        identity.get("sessionName") == resource.get("acpx_session"),
        identity.get("agentFsSession") == resource.get("agentfs_session"),
    ))
    if not using_herdr():
        verified = core_matches and isinstance(presentation, dict) and presentation.get("kind") == "headless" and resource.get("tab") is None and resource.get("pane") is None
        return {"transport": "headless", "presentationVerified": verified, "herdrVisible": False, "identityMatches": verified}
    pane_result = run(["herdr", "pane", "get", str(resource["pane"])]).stdout
    try:
        pane = json.loads(pane_result)["result"]["pane"]
    except (json.JSONDecodeError, KeyError, TypeError) as error:
        raise DelegateError(f"invalid Herdr pane observation: {error}") from error
    identity_matches = core_matches and isinstance(presentation, dict) and all((
        presentation.get("kind") == "herdr",
        presentation.get("agent") == resource.get("agent"),
        presentation.get("tabId") == resource.get("tab"),
        presentation.get("paneId") == resource.get("pane"),
    ))
    visible = pane.get("pane_id") == resource.get("pane") and pane.get("tab_id") == resource.get("tab")
    return {"transport": "herdr", "presentationVerified": visible and identity_matches, "herdrVisible": visible, "identityMatches": identity_matches}


def close_acpx_session(resource: dict[str, Any]) -> dict[str, Any]:
    closed = run_acpx_again(resource, None, "close", "close")
    if closed.get("processExitCode") != 0 or closed.get("closed") is not True or closed.get("noSession") is not True:
        raise DelegateError(f"ACPX session close failed: {closed}")
    return closed


def close_acpx_attempt(resource: dict[str, Any]) -> dict[str, Any]:
    closed = close_acpx_session(resource)
    verify_provider_links(resource)
    if using_herdr():
        run([
            "herdr", "pane", "release-agent", str(resource["pane"]),
            "--source", "pi-agent-wave-acpx", "--agent", str(resource["agent"]),
            "--seq", "4",
        ], check=False)
    return closed



def configuration_self_writes(resource: dict[str, Any]) -> list[dict[str, Any]]:
    """Tolerated configuration self-writes observed by provider verification, in file-name order."""
    observed = resource.get("configuration_self_writes")
    if not isinstance(observed, dict):
        return []
    return [observed[name] for name in sorted(observed)]



def parse_json_action(output: str, action: str) -> dict[str, Any] | None:
    for line in reversed(output.strip().splitlines()):
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict) and value.get("action") == action:
            return value
    return None


def run_structured_cancel(resource: dict[str, Any]) -> dict[str, Any]:
    completed = run([str(resource["acpx_cancel_script"])])
    result = parse_json_action(completed.stdout, "cancel_attempt")
    if completed.returncode != 0 or result is None:
        raise DelegateError(completed.stderr.strip() or "structured ACPX cancellation failed")
    expected_identity = {
        "sessionName": resource["acpx_session"],
        "recordId": resource["acpx_record_id"],
        "attemptKey": resource["acpx_attempt_key"],
    }
    if any(result.get(key) != value for key, value in expected_identity.items()):
        raise DelegateError("structured ACPX cancellation returned mismatched attempt identity")
    required = ["cancelled", "structuredCancelled", "closed", "noSession"]
    if any(result.get(name) is not True for name in required):
        raise DelegateError("structured ACPX cancellation did not prove cancel_result, cancelled terminal, session_closed, and no-session")
    return result


FAILURE_DIAGNOSTIC_EVENT_LIMIT = 20
FAILURE_DIAGNOSTIC_EVENT_CHARS = 500
FAILURE_DIAGNOSTIC_STDERR_BYTES = 4096
FAILURE_DIAGNOSTIC_REDACTIONS = (
    (re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY"), "[redacted]"),
    # Provider keys are not all Anthropic-shaped: the keychain-resolved key on the author's host is
    # `sk-` prefixed, 114 characters, and contains dots, which the pattern above does not match.
    (re.compile(r"\bsk-[A-Za-z0-9._~+/=-]{16,}"), "[redacted]"),
    (re.compile(r"\b[A-Z0-9_]*(TOKEN|API_KEY|SECRET)[A-Z0-9_]*\b\s*[=:]\s*[^\s,\"]+"), "[redacted]"),
    # ACP agents announce the signed-in account; the bundle is retained on disk, so identity is stripped too.
    (re.compile('("(?:email|accountId|account_id)"\\s*:\\s*)"[^"]*"'), '\\1"[redacted]"'),
)


def redact_failure_text(value: str) -> str:
    """Masks credential-shaped material with the production secret-scan pattern plus token assignments."""
    for pattern, replacement in FAILURE_DIAGNOSTIC_REDACTIONS:
        value = pattern.sub(replacement, value)
    return value


def _read_text_tail(path: Path, limit: int, clean: Callable[[str], str] = redact_failure_text) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return clean(text)[-limit:]


def read_settlement_evidence(evidence_path: Path) -> dict[str, Any] | None:
    """The settlement record the runtime wrote, or None when it is absent or unreadable."""
    try:
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return evidence if isinstance(evidence, dict) else None


def worker_stream_source(resource: dict[str, Any]) -> Path | None:
    """The worker's own stream, wherever this mode put it, or None when it wrote none.

    A prompt worker's stream is written by RuntimeOutputFiles beside its result file, not at the
    attempt-directory path the worker configuration names; that path only carries a `close` run. Nearest
    first, so both the retained capture and the failure bundle read the same real stream.
    """
    worker_result = str(resource.get("worker_result", ""))
    sources = [Path(worker_result).parent / "runtime-output" / "worker.stdout.ndjson"] if worker_result else []
    sources.append(Path(str(resource.get("attempt_dir", ""))) / "worker.stdout.ndjson")
    return next((path for path in sources if path.is_file()), None)


def vm_provider_failure(resource: dict[str, Any]) -> str | None:
    from vm_diagnostic import TERMINAL_FAILURE
    source = worker_stream_source(resource)
    events = _recent_worker_events(source, 1) if source else []
    if not events or not isinstance(events[0], dict) or events[0].get('jsonrpc') != '2.0':
        return None
    error = events[0].get('error')
    if not isinstance(error, dict) or error.get('code') != -32603:
        return None
    message = error.get('message')
    return message if isinstance(message, str) and TERMINAL_FAILURE.fullmatch(message) else None


def _call_policy_envelope(resource: dict[str, Any]) -> bool:
    try:
        from call_policy import call_policy_digest, validate_call_policy
        adaptive = json.loads(Path(resource['vm_request']).read_bytes()).get('adaptive', {})
        if not isinstance(adaptive, dict) or 'callPolicy' not in adaptive:
            return False
        policy = validate_call_policy(adaptive.get('callPolicy'))
        return adaptive.get('callPolicyDigest') == call_policy_digest(policy)
    except (OSError, ValueError, TypeError, KeyError):
        return False


def adaptive_provider_cause(resource: dict[str, Any], error: Exception) -> str | None:
    if 'vm_adaptive' not in resource:
        return None
    from adaptive.chain_verifier import UnfinishedProviderCall
    from call_policy import STOP_MESSAGES
    from vm_diagnostic import PROVIDER_FAILURE
    if _call_policy_envelope(resource):
        if not vm_failure_matches_attempt(resource):
            return None
        cause = vm_provider_failure(resource)
        code = getattr(error, 'code', None)
        if isinstance(error, ValueError) and code in STOP_MESSAGES and error.args == (STOP_MESSAGES[code],):
            expected = f'VM execution failed: {code}'
            return expected if cause == expected else None
        if cause == 'VM execution failed: call.insufficient_capacity':
            return cause
        if cause and (PROVIDER_FAILURE.fullmatch(cause) or cause == 'VM proposal deadline exceeded'):
            return cause
        return None
    if not isinstance(error, UnfinishedProviderCall) or not vm_failure_matches_attempt(resource):
        return None
    cause = vm_provider_failure(resource)
    if cause and (PROVIDER_FAILURE.fullmatch(cause) or cause == 'VM proposal deadline exceeded'):
        return cause
    return None


def publish_adaptive_failure(resource: dict[str, Any], error: Exception, cause: str, path: Path) -> bool:
    """Publish only a bound v2 provider stop. No incomplete tree or answer enters staging."""
    from adaptive.chain_verifier import UnfinishedProviderCall
    if not isinstance(error, UnfinishedProviderCall) or not error.automatic or resource.get('node') != 'implement':
        return False
    worker = resource.get('worker_observation')
    if (not isinstance(worker, dict) or worker.get('schemaVersion') != 2 or worker.get('resultContract') != 'runtime-v1'
            or worker.get('attemptKey') != resource['acpx_attempt_key']):
        return False
    directory = Path(resource['attempt_dir'])
    if (resource.get('worker_result') != str(directory / 'worker-result.json')
            or worker.get('outputDir') != str(directory / 'runtime-output')
            or worker_stream_source(resource) != directory / 'runtime-output' / 'worker.stdout.ndjson'):
        return False
    output = worker.get('output')
    if not isinstance(output, dict) or output.get('attemptKey') != worker['attemptKey']:
        return False
    outcome = output.get('outcome')
    if not isinstance(outcome, dict) or outcome.get('kind') not in ('failed', 'exited'):
        return False
    code = outcome.get('exitCode')
    if type(code) is not int or code < 0:
        return False
    # The process exit alone cannot distinguish provider refusal from a transport failure.
    # Keep the broker's exact terminal reason for the ordinary graph retry classifier.
    evidence = dict(schemaVersion=1, resultContract='runtime-v1', attemptKey=worker['attemptKey'],
                    outcome=dict(kind='failed', exitCode=code, error=cause), candidate=None,
                    observation=None, answer=None, stagedFiles=0, diagnostics=[])
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, mode='w') as stream:
            json.dump(evidence, stream, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
            os.link(stream.name, path)
    except OSError:
        return False
    resource['first_failure_reason'] = cause
    return True


def vm_failure_matches_attempt(resource: dict[str, Any]) -> bool:
    try:
        path = Path(resource['vm_request'])
        attempt = resource['acpx_attempt_key']
        return (isinstance(attempt, str) and bool(attempt) and path == Path(resource['attempt_dir']) / 'vm.json'
                and not path.is_symlink() and json.loads(path.read_bytes())['attempt'] == attempt)
    except (OSError, ValueError, RecursionError, KeyError, TypeError):
        return False


def vm_failure_category(resource: dict[str, Any], error: Exception, code: str, cause: str | None) -> str | None:
    """Display metadata only. Never change the error used by retry classification."""
    if not vm_failure_matches_attempt(resource):
        return None
    if code.startswith(('inventory.', 'source.')):
        return code
    if type(error) is TimeoutError and error.args == ('VM verification timed out',):
        return 'verification.timeout'
    # Only vm_provider_failure's anchored terminal allowlist reaches here, never a draft or earlier correction.
    if not cause:
        return code if code == 'verification.guest-rejected' else None
    if cause.startswith('VM execution failed: '):
        return cause.removeprefix('VM execution failed: ')
    if cause == 'VM proposal deadline exceeded':
        return 'provider.deadline'
    if cause.startswith('VM provider invalid proposal'):
        return 'proposal.invalid'
    if cause.startswith(('VM provider stream failed', 'VM provider invalid event stream')):
        return 'provider.stream'
    return 'provider.request' if cause.startswith('VM provider ') else None


def _stream_tail(path: Path, limit: int) -> str:
    """The final `limit` stream lines, each truncated to the diagnostic event window and redacted.

    Lines are kept as written rather than parsed: the stream is NDJSON whose unparsable lines are exactly what a
    capture failure needs to show, so a line that is not JSON is retained as text instead of being dropped.
    """
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    return "".join(f"{redact_failure_text(line)[:FAILURE_DIAGNOSTIC_EVENT_CHARS]}\n" for line in lines[-limit:])


def _recent_worker_events(path: Path, limit: int, clean: Callable[[Any], Any] | None = None) -> list[object]:
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    events: list[object] = []
    for line in lines[-limit:]:
        if clean is not None:
            try:
                line = json.dumps(clean(json.loads(line)), ensure_ascii=True)
            except (ValueError, RecursionError):
                line = '[unparseable VM event omitted]'
        try:
            events.append(json.loads(redact_failure_text(line)[:FAILURE_DIAGNOSTIC_EVENT_CHARS]))
        except json.JSONDecodeError:
            events.append(redact_failure_text(line[:FAILURE_DIAGNOSTIC_EVENT_CHARS]))
    return events



STARTUP_FAILURE_PREFIX = "ACPX session ensure failed"
STARTUP_EVIDENCE_FILE_BYTES = 256 * 1024
STARTUP_EVIDENCE_MAX_FILES = 64
STARTUP_EVIDENCE_VERSION_TIMEOUT_SECONDS = 10
# Credential and account files never enter the evidence directory, even when one sits inside a copied tree.
STARTUP_EVIDENCE_SKIPPED_NAMES = frozenset({"auth.json", ".credentials.json", "setup-token", ".claude.json"})


def evidence_name_component(value: object) -> str:
    """One path component of a retained evidence name; store.ts:startupFailureEvidenceDirectory applies the same rule."""
    return re.sub(r"[^A-Za-z0-9_-]", "-", str(value))


def startup_failure_evidence_dir(resource: dict[str, Any]) -> Path:
    """`<graph home>/evidence/<runId>/startup-failure-<operation>-<transient>-<model>/` for one attempt."""
    name = "-".join([
        "startup-failure",
        evidence_name_component(resource.get("operation_id")),
        evidence_name_component(resource.get("transient_attempt", 0)),
        evidence_name_component(resource.get("model")),
    ])
    return graph_db_path().parent / "evidence" / evidence_name_component(resource.get("run_id")) / name


def is_startup_failure(result: object) -> bool:
    """True when the worker result records a `sessions ensure` that failed, so no prompt ever ran."""
    output = result.get("output") if isinstance(result, dict) else None
    outcome = output.get("outcome") if isinstance(output, dict) else None
    return isinstance(outcome, dict) and outcome.get("kind") == "failed" and str(outcome.get("error", "")).startswith(STARTUP_FAILURE_PREFIX)


def _first_output_line(argv: list[str]) -> str:
    try:
        completed = subprocess.run(argv, capture_output=True, text=True, timeout=STARTUP_EVIDENCE_VERSION_TIMEOUT_SECONDS, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return f"unavailable: {type(error).__name__}"
    lines = (completed.stdout or completed.stderr or "").strip().splitlines()
    return redact_failure_text(lines[0][:200]) if lines else f"no output (exit {completed.returncode})"


def startup_failure_versions(acpx_home: Path, attempt_dir: Path) -> dict[str, Any]:
    """The executables a failed start ran through, and every pi-acp build npm resolved for it."""
    acpx = shutil.which("acpx") or "acpx"
    try:
        configured = json.loads((attempt_dir / "worker-config.json").read_text(encoding="utf-8")).get("acpxExecutable")
        if isinstance(configured, str) and configured:
            acpx = configured
    except (OSError, json.JSONDecodeError, AttributeError):
        pass
    pi_acp: list[str] = []
    for manifest in sorted((acpx_home / ".npm" / "_npx").glob("*/node_modules/pi-acp/package.json")):
        try:
            pi_acp.append(str(json.loads(manifest.read_text(encoding="utf-8")).get("version")))
        except (OSError, json.JSONDecodeError, AttributeError):
            pi_acp.append("unreadable")
    return {
        "schemaVersion": 1,
        "agentfs": _first_output_line([shutil.which("agentfs") or "agentfs", "--version"]),
        "acpx": _first_output_line([acpx, "--version"]),
        "pi": _first_output_line([shutil.which("pi") or "pi", "--version"]),
        "node": _first_output_line([shutil.which("node") or NODE, "--version"]),
        "piAcp": pi_acp,
    }


def retain_startup_failure_evidence(resource: dict[str, Any], attempt_dir: Path) -> Path:
    """Copy what can explain a failed `sessions ensure` out of the attempt before settlement deletes it.

    Only named sources are read, so no materialized credential can be reached. A repeat call adds files not yet
    retained and rewrites none: the abort after a failed close must not replace the prompt-time configuration.
    """
    destination = startup_failure_evidence_dir(resource)
    destination.mkdir(parents=True, exist_ok=True, mode=0o700)
    for private in (destination.parent, destination):
        private.chmod(0o700)
    output_dir = attempt_dir / "runtime-output"
    acpx_home = Path(str(resource.get("acpx_home") or attempt_dir / "acpx-home"))
    sources: list[tuple[Path, str]] = [
        (output_dir / "worker.stderr.txt", "worker.stderr.txt"),
        (output_dir / "environment.json", "environment.json"),
        (attempt_dir / "worker-config.json", "worker-config.json"),
    ]
    sources += [(log, f"_logs/{log.name}") for log in sorted((acpx_home / ".npm" / "_logs").glob("*.log"))]
    state = acpx_home / ".acpx"
    if state.is_dir():
        sources += [(path, f"acpx-state/{path.relative_to(state)}") for path in sorted(state.rglob("*")) if path.is_file()]
    for source, relative in sources[:STARTUP_EVIDENCE_MAX_FILES]:
        if source.name in STARTUP_EVIDENCE_SKIPPED_NAMES or source.is_symlink() or not source.is_file():
            continue
        if not any(source.resolve().is_relative_to(root.resolve()) for root in (attempt_dir, acpx_home)):
            continue
        target = destination / relative
        if target.exists():
            continue
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        target.parent.chmod(0o700)
        write_private(target, _read_text_tail(source, STARTUP_EVIDENCE_FILE_BYTES))
    versions = destination / "versions.json"
    if not versions.exists():
        write_private(versions, json.dumps(startup_failure_versions(acpx_home, attempt_dir), indent=2, sort_keys=True) + "\n")
    return destination


def retain_cache_rejection(resource: dict[str, Any], snapshot: Path, rejection: dict[str, Any]) -> Path:
    """Publish diagnostic evidence, not replay authority. Never replace a prior attempt's record."""
    key = resource["acpx_attempt_key"]
    if rejection.get("attemptKey") != key or not isinstance(rejection.get("audit"), dict):
        raise ValueError("invalid rejected audit identity")
    parent = graph_db_path().parent / "evidence" / evidence_name_component(resource["run_id"])
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = parent / ("cache-" + hashlib.sha256(key.encode()).hexdigest())
    attempt = Path(resource["attempt_dir"])
    sources = [snapshot, attempt / "worker-result.json", attempt / "runtime-output" / "public-answer.txt"]
    record = {
        **rejection, "schemaVersion": 1, "runId": resource["run_id"], "operationId": resource["operation_id"],
        "baseRevision": resource.get("base_revision"), "ownedPaths": resource["owned_paths"],
        "policyDigest": resource.get("policy_digest"), "model": resource.get("model"),
        "workerExit": resource.get("worker_exit"), "reason": resource["first_failure_reason"],
    }
    scratch = Path(tempfile.mkdtemp(dir=parent, prefix=".cache-rejection-"))
    try:
        digests = {}
        remaining = 64 * 1024 * 1024
        for source in sources:
            if not source.resolve().is_relative_to(attempt.resolve()) or not stat.S_ISREG(source.lstat().st_mode):
                raise ValueError("unsafe cache evidence source")
            with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
                data = stream.read(remaining + 1)
            if len(data) > remaining:
                record["payloadError"] = "cache evidence exceeds 64 MiB"
                for name in digests:
                    (scratch / name).unlink()
                digests.clear()
                break
            remaining -= len(data)
            digests[source.name] = hashlib.sha256(data).hexdigest()
            if source == snapshot and digests[source.name] != rejection.get("snapshotDigest"):
                raise ValueError("snapshot changed after audit")
            write_cache_file(scratch / source.name, data)
        record["digests"] = digests
        encoded = json.dumps(record, sort_keys=True).encode()
        write_cache_file(scratch / "audit.json", encoded)
        write_cache_file(scratch / "audit.sha256", hashlib.sha256(encoded).hexdigest().encode())
        sync_evidence_directory(scratch)
        scratch.rename(target)
        sync_evidence_directory(parent)
        return target / "audit.json"
    finally:
        if scratch.exists():
            shutil.rmtree(scratch)


def write_cache_file(path: Path, data: bytes) -> None:
    with path.open("xb") as stream:
        os.fchmod(stream.fileno(), 0o400)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def sync_evidence_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sync_archive_directory(directory: Path) -> None:
    fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def retain_adaptive_chain(resource: dict[str, Any]) -> list[str]:
    """Move only stopped, private checkpoint records; never archive the broker home."""
    if 'vm_adaptive' not in resource:
        return []
    try:
        from vm_dispatch import adaptive_binding
        request = Path(resource['vm_request'])
        source = request.parent / 'adaptive'
        marker = request.parent / 'adaptive-retaining'
        moving = os.path.lexists(source)
        if not moving and not os.path.lexists(marker):
            return []
        run_id = resource['run_id']
        if (not re.fullmatch(r'[A-Za-z0-9_-]{1,256}', run_id)
                or request.is_symlink() or not request.is_file()):
            return ['adaptive evidence identity refused']
        raw = request.read_bytes()
        if adaptive_binding(json.loads(raw)) != resource['vm_adaptive']:
            return ['adaptive evidence binding refused']
        parent = graph_db_path().parent
        for component in ('evidence', run_id):
            parent /= component
            parent.mkdir(mode=0o700, exist_ok=True)
            if not stat.S_ISDIR(parent.lstat().st_mode):
                return ['adaptive evidence directory refused']
        binding = hashlib.sha256(resource['acpx_attempt_key'].encode()).hexdigest()
        target = parent / f'adaptive-{binding}'
        target.mkdir(mode=0o700, exist_ok=True)
        info = target.lstat()
        destination = target / 'adaptive'
        if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077 or moving == os.path.lexists(destination):
            return ['adaptive evidence destination refused']
        journal = (source if moving else destination).lstat()
        if not stat.S_ISDIR(journal.st_mode) or journal.st_mode & 0o077:
            return ['adaptive evidence journal refused']
        identity = f'{binding}:{journal.st_dev}:{journal.st_ino}:{hashlib.sha256(raw).hexdigest()}'.encode()
        snapshot = target / 'vm.json'
        if os.path.lexists(snapshot):
            info = snapshot.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077
                    or info.st_size != len(raw) or snapshot.read_bytes() != raw):
                return ['adaptive evidence request conflict']
        elif not moving:
            return ['adaptive evidence request missing']
        else:
            fd = os.open(snapshot, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
        # The marker fences recursive cleanup even after rename removes the source.
        if os.path.lexists(marker):
            info = marker.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077
                    or info.st_size != len(identity) or marker.read_bytes() != identity):
                return ['adaptive evidence marker conflict']
        else:
            fd = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(identity)
                stream.flush()
                os.fsync(stream.fileno())
        if moving:
            for private_file in (snapshot, marker):
                with private_file.open('rb') as saved:
                    os.fsync(saved.fileno())
            sync_archive_directory(source.parent)
            sync_archive_directory(target)
            source.rename(destination)
        for directory in (target, parent, parent.parent, source.parent):
            sync_archive_directory(directory)
        marker.unlink()
        # Optional display sample only. Absence cannot affect settlement.
        try:
            sample = request.with_name('vm-progress.json')
            info = sample.lstat()
            if stat.S_ISREG(info.st_mode) and not info.st_mode & 0o077 and info.st_nlink == 1 and info.st_size <= 1024:
                sample.rename(target / sample.name)
        except OSError:
            pass
        return []
    except (OSError, KeyError, ValueError, TypeError):
        return ['adaptive evidence retention failed']


def retain_proposal_metrics(resource: dict[str, Any], *, aborted: bool) -> None:
    """Independent of immutable settlement; a missing final snapshot is not zero calls."""
    if not resource.get('vm_request'):
        return
    try:
        from vm_evidence import load
        from vm_proposal_facts import valid
        run_id, operation = resource['run_id'], resource['operation_id']
        if not all(re.fullmatch(r'[A-Za-z0-9_-]{1,256}', key) for key in (run_id, operation)):
            return
        key = resource['acpx_attempt_key']
        if not key:
            return
        binding = hashlib.sha256(key.encode()).hexdigest()
        debug = {}
        if vm_failure_matches_attempt(resource):
            try:
                debug = load(Path(resource['vm_request']), key) or {}
            except (OSError, ValueError, TypeError, RecursionError):
                pass
        facts = debug.get('proposalDiagnostic')
        if not valid(facts, binding):
            facts = None
        complete = not aborted and facts and debug.get('proposalFinal') is True
        record = dict(version=1, runId=run_id, operationId=operation, binding=binding,
                      coverage='complete' if complete else 'partial', diagnostic=facts)
        parent = graph_db_path().parent
        for component in ('evidence', run_id):
            parent /= component
            parent.mkdir(mode=0o700, exist_ok=True)
            if not stat.S_ISDIR(parent.lstat().st_mode):
                return
        with tempfile.NamedTemporaryFile(dir=parent, mode='w', encoding='utf-8') as out:
            json.dump(record, out, separators=(',', ':'))
            out.flush()
            os.fsync(out.fileno())
            os.link(out.name, parent / f'proposal-{binding}.json')
    except Exception:
        # Diagnostic failure, including an already published attempt, never blocks cleanup.
        return


def source_history(resource: dict[str, Any]) -> dict[str, str]:
    if resource.get('vm_request'):
        debit = Path(resource['vm_request']).with_suffix('.correction')
        try:
            if debit.is_file() and not debit.is_symlink() and debit.stat().st_size == 6 and debit.read_bytes() == b'syntax':
                return {'sourceHistory': 'preflight.syntax'}
        except OSError:
            pass  # History cannot govern settlement.
    return {}


def write_failure_diagnostics(resource: dict[str, Any], reason: str) -> Path | None:
    """Retain a bounded private diagnostic bundle before the attempt directory is removed."""
    attempt_dir = Path(str(resource.get("attempt_dir", "")))
    run_dir = Path(str(resource.get("run_dir", "")))
    if not attempt_dir.is_dir() or not run_dir.is_dir():
        return None
    vm = bool(resource.get('vm_request'))
    debug = None
    proposal = None
    guest = None
    sanitize: Callable[[Any], Any] = redact_failure_text
    if vm:
        from vm_evidence import load, safe_sanitizer
        sanitize = safe_sanitizer(attempt_dir)
        try:
            debug = load(attempt_dir / 'vm.json', str(resource.get('acpx_attempt_key', '')),
                         resource.pop('vm_settlement_trace', None))
            if debug:
                guest = debug.pop('brokerGuest', None)
                facts = debug.pop('proposalDiagnostic', None)
                debug.pop('proposalFinal', None)
                from vm_proposal_facts import valid
                if valid(facts, debug['binding']) and vm_failure_matches_attempt(resource):
                    proposal = facts
        except (OSError, ValueError, RecursionError, TypeError, ImportError):
            pass
        # A settlement rejection belongs to the verifier, never to an earlier broker probe.
        if 'vm_verifier_guest' in resource:
            guest = None
            detail = resource.pop('vm_verifier_guest')
            try:
                from vm.guest import valid_guest_detail
                if valid_guest_detail(detail) and detail['kind'] == 'verify':
                    guest = detail
            except (ImportError, TypeError, ValueError):
                pass
    result: object = {}
    result_path = attempt_dir / "worker-result.json"
    if result_path.exists():
        try:
            raw = result_path.read_text(encoding='utf-8')
            result = json.loads(raw if vm else redact_failure_text(raw))
        except (ValueError, OSError, RecursionError):
            result = {"unreadable": True}
    terminal = result.get("terminal") if isinstance(result, dict) else None
    suffix = str(resource.get("operation_id") or attempt_dir.name)
    startup_evidence: dict[str, str] = {}
    if is_startup_failure(result):
        try:
            startup_evidence["startupFailureEvidence"] = str(retain_startup_failure_evidence(resource, attempt_dir))
        except OSError as error:
            startup_evidence["startupFailureEvidenceError"] = type(error).__name__
    changed_configuration = []
    for index, item in enumerate(resource.get("provider_links", [])):
        if item.get("kind") != "snapshot":
            continue
        link = Path(str(item["link"]))
        if link.name == "setup-token":
            continue
        try:
            roots = [attempt_dir.resolve(), Path(str(resource.get("acpx_home", attempt_dir))).resolve()]
            if link.is_symlink() or not link.is_file() or not any(link.resolve().is_relative_to(root) for root in roots):
                continue
            data = link.read_bytes()
            observed = hashlib.sha256(data).hexdigest()
            if observed == item["sha256"]:
                continue
            if vm:
                changed_configuration.append({'name': link.name, 'expectedSha256': item['sha256'], 'observedSha256': observed})
                continue
            retained = run_dir / f"changed-configuration-{suffix}-{index}-{link.name}"
            write_private_bytes(retained, data)
            changed_configuration.append({"name": link.name, "expectedSha256": item["sha256"], "observedSha256": observed, "retainedPath": str(retained)})
        except OSError as error:
            changed_configuration.append({"name": link.name, "retentionError": type(error).__name__})
    bundle = {
        "schemaVersion": 1,
        "runId": resource.get("run_id"),
        "operationId": resource.get("operation_id"),
        "agentName": resource.get("agent"),
        "node": resource.get("node"),
        "role": resource.get("role"),
        "acpAgent": resource.get("acp_agent"),
        "selectedModel": resource.get("model"),
        "acpxSession": resource.get("acpx_session"),
        "agentFsSession": resource.get("agentfs_session"),
        "attemptKey": resource.get("acpx_attempt_key"),
        "reason": resource.setdefault("first_failure_reason", redact_failure_text(reason)[:2000]),
        "processExitCode": result.get("processExitCode") if isinstance(result, dict) else None,
        "terminalKind": terminal.get("kind") if isinstance(terminal, dict) else None,
        "workerResult": result,
        "agentFsSnapshot": resource.get("agentfs_snapshot"),
        "cacheEvidence": resource.get("cache_evidence"),
        "cacheEvidenceError": resource.get("cache_evidence_error"),
        "workerExit": resource.get("worker_exit"),
        "changedConfiguration": changed_configuration,
        # A prompt or a failed ensure writes its stderr beside its result; a close run writes worker-close.stderr.txt.
        "stderrTail": _read_text_tail(next((path for path in (attempt_dir / "runtime-output" / "worker.stderr.txt", attempt_dir / "worker.stderr.txt") if path.is_file()), attempt_dir / "worker.stderr.txt"), FAILURE_DIAGNOSTIC_STDERR_BYTES, sanitize),
        "closeStderrTail": _read_text_tail(attempt_dir / "worker-close.stderr.txt", FAILURE_DIAGNOSTIC_STDERR_BYTES, sanitize),
        "recentEvents": _recent_worker_events(worker_stream_source(resource) or attempt_dir / "worker.stdout.ndjson", FAILURE_DIAGNOSTIC_EVENT_LIMIT, sanitize if vm else None),
        **startup_evidence,
    }
    if vm:
        if resource.get('vm_failure_category'):
            bundle['vmFailure'] = resource['vm_failure_category']
        if 'vm_source_reports' in resource:
            bundle['sourceReports'] = resource['vm_source_reports']
        bundle.update(source_history(resource))
        secondary = resource.get('vm_failure_secondary')
        if secondary not in ('journal.ambiguous-launch', 'call.deadline'):
            secondary = None
        # A failed probe precedes the execution claim; it cannot explain a claimed launch.
        if guest and (bundle.get('vmFailure') != 'verification.guest-rejected' or
                      (secondary and guest['kind'] != 'execute')):
            guest = None
        if (guest or secondary) and vm_failure_matches_attempt(resource):
            bundle['vmDiagnostic'] = dict(version=1, guest=guest, secondary=secondary)
        if proposal:
            bundle['proposalDiagnostic'] = proposal
        if debug:
            bundle['untrustedDebugEvidence'] = debug
        for key in ('reason', 'workerResult', 'stderrTail', 'closeStderrTail', 'recentEvents', 'untrustedDebugEvidence'):
            if key in bundle:
                bundle[key] = sanitize(bundle[key])
    path = run_dir / f"failure-{suffix}.json"
    write_private(path, json.dumps(bundle, indent=2, sort_keys=True) + "\n")
    return path


def without_target_paths(text: str) -> str:
    """Reduce absolute path tokens to their basename so credential targets never reach a log or report."""
    return re.sub(r"(?:/[A-Za-z0-9._:@+~-]+){2,}", lambda match: Path(match.group(0)).name, text)


def owned_cleanup_directories(run_dir: Path, resource: dict[str, Any]) -> tuple[list[Path], list[str]]:
    """The attempt directories cleanup may remove, and a refusal for every recorded one it may not.

    `state.json` lives in the run directory, which the worker's sandbox may write, so the paths a resource
    records are claims, not authority. The run directory is the authority: the supervisor names it and
    `require_run_dir` validated it. A recorded directory is removed only when it lies strictly inside that
    run directory by real path and is not itself a symbolic link; anything else is refused and reported,
    never removed. Settled and aborted cleanup both remove through here and nowhere else.
    """
    if run_dir.is_symlink():
        return [], ["refusing to remove directories beneath a linked run directory"]
    # Normalize platform aliases above the run (macOS /tmp -> /private/tmp) so a caller passing the literal
    # path the resource recorded is contained by the same real path require_run_dir validated. Components
    # below the run stay literal for the descriptor-relative walk.
    root = run_dir.resolve()
    targets: list[Path] = []
    refusals: list[str] = []
    for field in ("attempt_dir", "acpx_home"):
        raw = resource.get(field)
        if raw is None or raw == "":
            continue
        candidate = Path(str(raw))
        if not isinstance(raw, str) or "\0" in raw or not candidate.is_absolute() or ".." in candidate.parts or not candidate.name:
            refusals.append(f"refusing to remove {field}: {raw!r} is not an attempt directory path")
            continue
        if os.path.islink(candidate):
            refusals.append(f"refusing to remove {field}: {candidate} is a symbolic link")
            continue
        # Only normalize platform aliases above the supervisor-validated run. Keep
        # the remaining components literal for the descriptor-relative walk.
        anchor = next((p for p in candidate.parents if p.name == root.name and p.parent.resolve() == root.parent), None)
        if anchor is None:
            refusals.append(f"refusing to remove {field}: {candidate} is not inside the run directory {root}")
            continue
        target = root / candidate.relative_to(anchor)
        if Path(os.path.realpath(target.parent)) != target.parent:
            refusals.append(f"refusing to remove {field}: linked parent inside {root}")
            continue
        if target not in targets:
            targets.append(target)
    return targets, refusals


def remove_owned_directories(run_dir: Path, resource: dict[str, Any], remove_tree: Any = None) -> tuple[list[Path], list[str]]:
    """Removes the attempt's directories inside `run_dir`; returns what it targeted and what it refused."""
    root = run_dir.resolve()
    targets, refusals = owned_cleanup_directories(run_dir, resource)
    for target in targets:
        if remove_tree is None:
            refusals.extend(remove_run_tree(root, target))
        else:
            remove_tree(target)
    return targets, refusals


def abort_acpx_attempt(run_dir: Path, resource: dict[str, Any], cancel_attempt: Any = run_structured_cancel, provider_verifier: Any = verify_provider_links, command_runner: Any = run, tab_closer: Any = close_created_tab, remove_tree: Any = None) -> list[str]:
    failures: list[str] = []
    from diag_emit import supervisor_event
    supervisor_event(resource, "lifecycle.terminal", "Attempt aborted before settlement completed.", {"state": "cancelled"}, severity="warn", terminal_state="cancelled")
    retain_proposal_metrics(resource, aborted=True)
    write_failure_diagnostics(resource, "attempt aborted before cleanup")
    failures.extend(stop_host_services(resource))
    launcher = Path(str(resource.get("acpx_cancel_script", "")))
    # A teardown only has something to cancel while the attempt launcher still exists; a repeat
    # cleanup after a completed teardown must converge instead of reporting an absent launcher.
    has_session = bool(resource.get('acpx_session')) and launcher.is_file()
    exit_record = resource.get('worker_exit')
    if (has_session and resource.get('vm_request') and not using_herdr()
            and isinstance(exit_record, dict) and exit_record.get('exited') is True):
        # A failed turn can leave an idle session with no active prompt to cancel.
        try:
            close_acpx_session(resource)
            resource['session_closure'] = 'close-proved'
            has_session = False
        except (DelegateError, OSError, subprocess.SubprocessError, ValueError):
            pass  # Still require the normal structured cancellation proof below.
    if has_session:
        try:
            cancel_result = cancel_attempt(resource)
            if isinstance(cancel_result, dict) and cancel_result.get("noSession") is True:
                resource["session_closure"] = "cancel-proved"
        except Exception as error:
            failures.append(f"ACPX cancel/close error: {without_target_paths(str(error))}")
    remaining_links = [Path(str(link.get("link") if isinstance(link, dict) else link)) for link in resource.get("provider_links", []) if str(link)]
    # Absence is the desired teardown end state, so integrity is only verified while a link is still there.
    if any(os.path.lexists(link) for link in remaining_links):
        try:
            provider_verifier(resource)
        except Exception as error:
            failures.append("provider link verification failed: " + without_target_paths(str(error)))
    if using_herdr():
        released = command_runner([
            "herdr", "pane", "release-agent", str(resource["pane"]),
            "--source", "pi-agent-wave-acpx", "--agent", str(resource["agent"]),
        ], check=False)
        if released.returncode != 0:
            failures.append(f"Herdr agent release failed: {released.stderr.strip()}")
        try:
            tab_closer(run_dir, str(resource["tab"]))
        except Exception as error:
            failures.append(f"Herdr tab release failed: {error}")
    retention = retain_adaptive_chain(resource)
    if retention:
        return failures + retention
    removed, refusals = remove_owned_directories(run_dir, resource, remove_tree)
    failures.extend(refusals)
    failures.extend(f"owned directory still exists: {owned_directory}" for owned_directory in removed if owned_directory.exists())
    return failures


def cleanup_absence_inventory(resource: dict[str, Any], tabs_output: str, pane_exists: bool, agent_exists: bool, process_output: str) -> dict[str, Any]:
    tab_id = str(resource.get("tab", ""))
    session_name = str(resource.get("acpx_session", ""))
    attempt_dir = Path(str(resource.get("attempt_dir", "")))
    acpx_home = Path(str(resource.get("acpx_home", "")))
    process_lines = [line.strip() for line in process_output.splitlines()]
    def owned_process(line: str) -> bool:
        # Identify the Python entry point, not filenames in a worker's arbitrary arguments.
        # A launch-acpx.sh process still owns an execution and must settle before cleanup passes.
        matches_session = bool(session_name) and session_name in line
        matches_attempt = bool(str(attempt_dir)) and str(attempt_dir) != "." and str(attempt_dir) in line
        if not (matches_session or matches_attempt):
            return False
        try:
            arguments = shlex.split(line)[1:]  # ps prefixes the command with its PID.
        except ValueError:
            return True
        if arguments and re.fullmatch(r"python(?:[0-9]+(?:\.[0-9]+)*)?", Path(arguments[0]).name):
            script_args = arguments[1:]
            while script_args and script_args[0] in {"-u", "-B"}:
                script_args = script_args[1:]
            script = script_args[0] if script_args else ""
            if Path(script).name in {"herdr_delegate.py", "headless_delegate.py", "headless_supervisor.py"}:
                return False
        return True

    owned_processes = [line for line in process_lines if owned_process(line)]
    queue_owner = [line for line in owned_processes if "acpx" in line and ("queue" in line or session_name in line)]
    repair_children = [line for line in owned_processes if "repair" in line or "report" in line]
    provider_links = [Path(str(link.get("link") if isinstance(link, dict) else link)) for link in resource.get("provider_links", [])]
    return {
        "tabAbsent": tab_id not in tabs_output,
        "paneAbsent": not pane_exists,
        "agentAbsent": not agent_exists,
        "queueOwnerAbsent": not queue_owner,
        "acpxSessionFilesAbsent": not acpx_home.exists(),
        "providerLinksAbsent": all(not os.path.lexists(link) for link in provider_links),
        "reportRepairChildAbsent": not repair_children,
        "attemptDirectoryAbsent": not attempt_dir.exists(),
        "ownedProcessesAbsent": not owned_processes,
        "ownedProcessMatches": owned_processes,
    }


def verify_cleanup_absence(run_dir: Path, resource: dict[str, Any], evidence_writer: Any = write_private,
                           *, settlement_digest: str | None = None) -> Path:
    if using_herdr():
        # An absence audit that cannot enumerate the workspace must say so: reading the variable directly
        # raised KeyError, and falling back to the resource's own tab would report a tab present.
        workspace = os.environ.get("HERDR_WORKSPACE_ID", "").strip()
        if not workspace:
            raise DelegateError("cleanup absence audit cannot verify Herdr tab absence: HERDR_WORKSPACE_ID is not set")
        tabs = run(["herdr", "tab", "list", "--workspace", workspace], check=False)
        pane = run(["herdr", "pane", "get", str(resource["pane"])], check=False)
        agent = run(["herdr", "agent", "get", str(resource["agent"])], check=False)
        tabs_output = tabs.stdout if tabs.returncode == 0 else str(resource["tab"])
        pane_exists = pane.returncode == 0
        agent_exists = agent.returncode == 0
    else:
        tabs_output = ""
        pane_exists = False
        agent_exists = False
    processes = run(["ps", "-axo", "pid=,command="], check=False)
    inventory = cleanup_absence_inventory(resource, tabs_output, pane_exists, agent_exists, processes.stdout)
    # Closure is only ever recorded from an observation: a structured cancellation that proved
    # no-session, a verified session close, or a session that is gone from both files and processes.
    closure = resource.get("session_closure")
    if closure is None:
        closure = "files-and-processes-absent" if inventory.get("acpxSessionFilesAbsent") is True and inventory.get("ownedProcessesAbsent") is True else "unproven"
    evidence = {
        "schemaVersion": 1,
        "agent": resource["agent"],
        **inventory,
        "sessionClosed": closure in ("cancel-proved", "close-proved", "files-and-processes-absent"),
        "sessionClosureEvidence": closure,
    }
    required = ["tabAbsent", "paneAbsent", "agentAbsent", "queueOwnerAbsent", "acpxSessionFilesAbsent", "providerLinksAbsent", "reportRepairChildAbsent", "attemptDirectoryAbsent", "ownedProcessesAbsent", "sessionClosed"]
    failures = [key for key in required if evidence.get(key) is not True]
    if failures:
        raise DelegateError("cleanup absence audit failed: " + "; ".join(failures))
    if settlement_digest is not None:
        evidence.update(attemptKey=resource["acpx_attempt_key"], settlementSha256=settlement_digest)
    evidence_path = run_dir / f"cleanup-{slugify(str(resource['agent']))}.json"
    evidence_writer(evidence_path, json.dumps(evidence, indent=2, sort_keys=True) + "\n")
    return evidence_path


def command_wait(args: argparse.Namespace) -> None:
    if using_herdr():
        require_herdr()
    else:
        require_worker_runtime()
    run_dir = require_run_dir(args.run_dir)
    resource = owned_resource(run_dir, args.agent_name)
    if args.timeout_ms is not None and args.timeout_ms <= 0:
        raise DelegateError("wait --timeout-ms must be a positive number of milliseconds")
    print(json.dumps(settle_runtime_attempt(run_dir, resource, args.timeout_ms), sort_keys=True))


def retain_incomplete_capture(run_dir: Path, resource: dict[str, Any], evidence_path: Path) -> Path | None:
    """Keep a bounded tail of the worker stream as private evidence when capture was not complete or produced no candidate.

    The attempt directory is removed after a clean settlement, which left the 2026-09-12 operations smoke 3 with an
    exited, candidate-less synthesis attempt (`output-outside-prompt`) and nothing to diagnose it from.

    A prompt worker's stream is written by RuntimeOutputFiles beside its result file, not at the attempt-directory
    path the worker configuration names; that path only carries a `close` run. Both are searched, nearest first,
    which is why run_74d142d5 (2026-09-16) retained nothing for exactly the failure this function exists to explain.

    The retained window is the failure bundle's own: the last FAILURE_DIAGNOSTIC_EVENT_LIMIT lines, each capped at
    FAILURE_DIAGNOSTIC_EVENT_CHARS. A stream runs to the 16 MB RuntimeOutputFiles cap, and nothing automated reads
    this file, so copying it whole put an unbounded artifact in durable storage for a human-sized diagnostic need.
    """
    evidence = read_settlement_evidence(evidence_path)
    if evidence is None:
        return None
    observation = evidence.get("observation")
    status = observation.get("captureStatus") if isinstance(observation, dict) else None
    if status == "complete" and evidence.get("candidate") is not None:
        return None
    source = worker_stream_source(resource)
    if source is None:
        return None
    retained = run_dir / f"runtime-capture-{slugify(str(resource['agent']))}.ndjson"
    if resource.get('vm_request'):
        from vm_evidence import safe_sanitizer
        events = _recent_worker_events(source, FAILURE_DIAGNOSTIC_EVENT_LIMIT, safe_sanitizer(Path(resource['attempt_dir'])))
        write_private(retained, ''.join(json.dumps(event) + '\n' for event in events))
    else:
        write_private(retained, _stream_tail(source, FAILURE_DIAGNOSTIC_EVENT_LIMIT))
    return retained


def settlement_base_dir(resource: dict[str, Any]) -> str:
    """The workspace the worker was dispatched in. Settlement may run from any directory (the supervisor's
    collect call does not change directory), so the current directory is never a substitute: the 2026-09-12
    build measurement staged against the supervisor's checkout and refused the real owned paths as escapes."""
    base_dir = resource.get("base_dir")
    if not isinstance(base_dir, str) or not base_dir:
        raise DelegateError("runtime settlement requires the dispatch working directory recorded at start (base_dir)")
    return base_dir


def require_settlement_base(resource: dict[str, Any], kind: str) -> None:
    """A repository coding settlement diffs against the Git HEAD recorded at dispatch; a home run has none and needs none."""
    if kind == "coding" and resource.get("workspace_mode") != "home" and not resource.get("base_revision"):
        raise DelegateError("coding settlement requires a Git base revision recorded at dispatch")


def runtime_settle_config(resource: dict[str, Any], kind: str, snapshot: Path | None, evidence_path: Path) -> dict[str, Any]:
    """The runtime-settle.json body for one attempt. A home run's coding settlement owns its whole working directory."""
    require_settlement_base(resource, kind)
    config: dict[str, Any] = {
        "schemaVersion": 1,
        "attemptKey": resource["acpx_attempt_key"],
        "workerResultPath": resource["worker_result"],
        "kind": kind,
        "baseDir": settlement_base_dir(resource),
        "baseRevision": resource.get("base_revision") or "none",
        "checkpointPath": resource.get("checkpoint_path") if kind == "operational" else None,
        "ownedPaths": resource.get("owned_paths", []),
        "readOnly": resource.get("read_only") is True,
        "snapshotPath": str(snapshot) if snapshot else None,
        "evidencePath": str(evidence_path),
    }
    if not resource.get('vm_request'):
        config['agentFsExecutable'] = shutil.which('agentfs') or 'agentfs'
    if 'vm_exclusions' in resource:
        proof = {'backend': 'diskless-linux', 'revision': resource['base_revision'],
                 'checks': resource['vm_checks'], 'excluded': resource['vm_exclusions']}
        if 'vm_snapshot_sha256' in resource:
            proof['snapshotSha256'] = resource['vm_snapshot_sha256']
        if resource.get('vm_inspection_v2'):
            proof['inspectionV2'] = True
        if 'vm_source_reports' in resource:
            proof['sourceReports'] = resource['vm_source_reports']
        if 'vm_submission' in resource:
            proof['submission'] = resource['vm_submission']
        proof.update(source_history(resource))
        config['vmProof'] = json.dumps(proof, sort_keys=True)
    if resource.get('vm_request'):
        # Settlement compares a second write against the same dispatch-frozen projection the guest was seeded
        # with (specification.md, second write pass); without it stageVmDelta refuses the applied destination.
        projection = Path(str(resource['run_dir'])) / 'vm-applied.json'
        if projection.exists():
            applied = json.loads(projection.read_bytes())
            if not isinstance(applied, list):
                raise DelegateError('invalid VM integration projection')
            config['vmAppliedBase'] = applied
    if kind == "coding" and resource.get("workspace_mode") == "home" and not resource.get('vm_request'):
        config["ownWholeBase"] = True
    return config


def recover_partial_attempt(
    run_dir: Path,
    resource: dict[str, Any],
    kind: str,
    evidence_path: Path,
    failure_reason: str,
) -> bool:
    """Best-effort partial settlement of a provably dead worker's retained public stream.

    Only runs after `wait_for_settled_agent` failed to observe `worker-result.json`, never when the
    worker is still alive, never for adaptive runs, and never overwrites an existing settlement.
    """
    try:
        if evidence_path.exists() or "vm_adaptive" in resource:
            return False
        pid = resource.get("worker_pid")
        worker_dead = isinstance(pid, int) and not isinstance(pid, bool) and pid > 0 and not process_alive(pid)
        provider_cause = vm_provider_failure(resource) if resource.get("vm_request") else None
        if not (worker_dead or provider_cause):
            return False
        if kind in ("coding", "operational") and resource.get("read_only") is True:
            return False
        source = worker_stream_source(resource)
        if source is None or not Path(source).is_file():
            return False
        config = runtime_settle_config(resource, kind, None, evidence_path)
        if resource.get("vm_request"):
            config["vmProof"] = json.dumps({
                "backend": "diskless-linux",
                "revision": resource.get("base_revision") or "unknown",
                "partialRecovery": True,
            }, sort_keys=True)
            if kind in ("coding", "operational"):
                from vm_dispatch import partial_collect
                try:
                    partial = partial_collect(resource)
                except Exception:
                    partial = None
                if isinstance(partial, dict) and partial.get("edits"):
                    config["vmDelta"] = partial
                    config["ownedPaths"] = list(partial["ownedPaths"])
        config.pop("adaptiveAnswer", None)
        config["recoverStreamPath"] = str(source)
        config["recoverFailureReason"] = redact_failure_text(failure_reason).strip()[:1800] or "worker died before publishing worker-result.json"
        settle_config = Path(str(resource["attempt_dir"])) / "runtime-settle-recover.json"
        settle_config.parent.mkdir(parents=True, exist_ok=True)
        write_private(settle_config, json.dumps(config, sort_keys=True) + "\n")
        settled = run(
            [NODE, "--experimental-strip-types", str(RUNTIME_SETTLE)],
            env={**os.environ, "PI_RUNTIME_SETTLE_CONFIG": str(settle_config)},
            check=False,
        )
        return (
            settled.returncode == 0
            and parse_json_action(settled.stdout, "runtime_settled") is not None
            and evidence_path.is_file()
        )
    except Exception:
        return False


def settle_runtime_attempt(run_dir: Path, resource: dict[str, Any], wait_timeout_ms: int | None = None) -> dict[str, Any]:
    """Retain the worker's answer and audited changes first; close, verify and clean up afterwards.

    Content retention is the essential commit: a session-close, provider-boundary or cleanup failure
    after it leaves the settlement record and its content in place and is reported as a
    post-settlement failure instead of discarding the attempt.
    """
    if resource.get('execution') == 'acpx-vm' and not resource.get('vm_request'):
        raise DelegateError('missing VM request; refusing legacy settlement')
    evidence_path = run_dir / f"runtime-settlement-{slugify(str(resource['agent']))}.json"
    node_name = str(resource.get("node"))
    kind = "coding" if node_name == "implement" else "operational" if node_name == "source_search" else "research"
    post_settlement_failures: list[str] = []
    recovered = False
    try:
        try:
            wait_for_settled_agent(run_dir, resource, wait_timeout_ms)
        except DelegateError as wait_error:
            if recover_partial_attempt(run_dir, resource, kind, evidence_path, str(wait_error)):
                recovered = True
            else:
                raise
        if not recovered:
            snapshot: Path | None = None
            vm_delta = None
            if resource.get('vm_request') and not evidence_path.exists():
                from vm_dispatch import collect
                try:
                    resource['vm_exclusions'], vm_delta = collect(resource)
                except (ValueError, OSError, KeyError, TypeError, sqlite3.Error, subprocess.SubprocessError) as error:
                    from vm_diagnostic import settlement_code
                    code = settlement_code(error) if isinstance(error, ValueError) else type(error).__name__
                    missing_execution = (isinstance(error, FileNotFoundError) and
                                         error.filename == str(Path(resource['vm_request']).with_suffix('.execution')))
                    if 'vm_adaptive' in resource:
                        cause = adaptive_provider_cause(resource, error)
                    else:
                        cause = vm_provider_failure(resource) if missing_execution or code == 'journal.ambiguous-launch' else None
                    resource['vm_failure_category'] = vm_failure_category(resource, error, code, cause)
                    if code == 'verification.guest-rejected' and resource['vm_failure_category'] == code:
                        resource['vm_verifier_guest'] = getattr(error, 'vm_guest_detail', None)
                    resource['vm_failure_secondary'] = (
                        code if code == 'journal.ambiguous-launch'
                        else 'call.deadline' if 'call.deadline' in getattr(error, 'secondary', ()) else None)
                    from vm_evidence import settlement_trace
                    resource['vm_settlement_trace'] = settlement_trace(error, code)
                    if 'vm_adaptive' not in resource or not cause or not publish_adaptive_failure(resource, error, cause, evidence_path):
                        raise DelegateError(cause or f'VM settlement refused: {code}') from None
            if kind in ("coding", "operational"):
                if resource.get("read_only") is True:
                    raise DelegateError(f"{kind} settlement requires an owned-write attempt")
                require_settlement_base(resource, kind)
                if not resource.get('vm_request'):
                    snapshot = snapshot_agentfs_db(resource)
            settle_config = Path(str(resource["attempt_dir"])) / "runtime-settle.json"
            if not evidence_path.exists():
                config = runtime_settle_config(resource, kind, snapshot, evidence_path)
                if vm_delta is not None:
                    config['vmDelta'] = vm_delta
                    if 'renames' in (resource.get('vm_build') or {}):
                        config['vmRenames'] = resource['vm_build']['renames']
                    if 'vm_adaptive' in resource:
                        config['adaptiveAnswer'] = resource['vm_adaptive_answer']
                write_private(settle_config, json.dumps(config, indent=2, sort_keys=True) + "\n")
                settled = run([NODE, "--experimental-strip-types", str(RUNTIME_SETTLE)], env={**os.environ, "PI_RUNTIME_SETTLE_CONFIG": str(settle_config)}, check=False)
                if settled.returncode != 0 or parse_json_action(settled.stdout, "runtime_settled") is None:
                    reason = f"runtime settlement failed: {redact_failure_text(settled.stderr[-FAILURE_DIAGNOSTIC_STDERR_BYTES:]) or settled.returncode}"
                    resource.setdefault("first_failure_reason", redact_failure_text(reason)[:2000])
                    rejection = parse_json_action(settled.stdout, "cache_rejected")
                    if rejection and snapshot and kind == "coding":
                        try:
                            resource["cache_evidence"] = str(retain_cache_rejection(resource, snapshot, rejection))
                        except (OSError, ValueError, KeyError) as error:
                            resource["cache_evidence_error"] = type(error).__name__
                    raise DelegateError(reason)
    except DelegateError as error:
        resource.setdefault("first_failure_reason", redact_failure_text(str(error))[:2000])
        cleanup_failures = abort_acpx_attempt(run_dir, resource)
        if cleanup_failures:
            error = DelegateError(f"{error}\n" + "\n".join(cleanup_failures))
        raise error
    capture_retained = retain_incomplete_capture(run_dir, resource, evidence_path)
    # An attempt that settles cleanly but retains no candidate is a failure the bounded capture tail alone
    # cannot explain: the bundle carries the worker result, terminal kind, exit and stderr tail beside it.
    settled_evidence = read_settlement_evidence(evidence_path)
    diagnostics_retained = (
        write_failure_diagnostics(resource, "attempt settled without a candidate")
        if settled_evidence is None or settled_evidence.get("candidate") is None
        else None
    )
    from diag_emit import supervisor_event
    if settled_evidence is not None and settled_evidence.get("candidate") is not None:
        supervisor_event(resource, "lifecycle.terminal", "Attempt settled with a retained candidate.", {"state": "returned"}, terminal_state="returned")
    else:
        supervisor_event(resource, "lifecycle.terminal", "Attempt settled without a candidate.", {"state": "failed"}, severity="warn", terminal_state="failed")
    session_closed = False
    provider_links_verified = False
    try:
        presentation_observation = observe_presentation_identity(resource)
        if presentation_observation.get("presentationVerified") is not True or presentation_observation.get("identityMatches") is not True:
            raise DelegateError("worker presentation identity does not match the registered attempt")
        close_result = close_acpx_attempt(resource)
        resource["session_closure"] = "close-proved"
        session_closed = close_result.get("closed") is True and close_result.get("noSession") is True
        provider_links_verified = True
    except DelegateError as error:
        post_settlement_failures.append(without_target_paths(str(error)))
    cleanup_failures = abort_acpx_attempt(run_dir, resource) if post_settlement_failures else []
    if not post_settlement_failures:
        retain_proposal_metrics(resource, aborted=False)
        retention = retain_adaptive_chain(resource)
        cleanup_failures.extend(retention)
        cleanup_failures.extend(stop_host_services(resource))
        if not retention:
            cleanup_failures.extend(remove_owned_directories(run_dir, resource)[1])
    # A settled Herdr worker keeps its tab until something closes it, and the absence audit below refuses
    # to pass while that tab is listed. The close is therefore part of settling rather than a remedy for a
    # failed wait, so it happens here: after the worker settled and its ACPX session closed, before the
    # audit. Its own failure is recorded and the audit still runs, so "the tab could not be closed" is
    # distinguishable from "the audit was never reached".
    try:
        close_settled_tab(run_dir, resource)
    except DelegateError as error:
        post_settlement_failures.append(str(error))
    cleanup_evidence: Path | None = None
    try:
        digest = None
        if session_closed and provider_links_verified and not post_settlement_failures and not cleanup_failures:
            try:
                digest = hashlib.sha256(evidence_path.read_bytes()).hexdigest()
            except OSError as error:
                post_settlement_failures.append(f"cannot bind cleanup to settlement: {error.strerror}")
        cleanup_evidence = verify_cleanup_absence(run_dir, resource, settlement_digest=digest)
    except DelegateError as error:
        post_settlement_failures.append(str(error))
    post_settlement_failures.extend(cleanup_failures)
    return {
        "valid": True,
        "resultContract": "runtime-v1",
        "settlementEvidencePath": str(evidence_path),
        "captureRetainedPath": str(capture_retained) if capture_retained else None,
        "diagnosticsPath": str(diagnostics_retained) if diagnostics_retained else None,
        "cleanupEvidencePath": str(cleanup_evidence) if cleanup_evidence else None,
        "sessionClosed": session_closed,
        "providerLinksVerified": provider_links_verified,
        "configurationSelfWrites": configuration_self_writes(resource),
        "postSettlementFailures": post_settlement_failures,
        "acpxSession": resource.get("acpx_session"),
        "agentFsSession": resource.get("agentfs_session"),
    }


def command_cleanup(args: argparse.Namespace) -> None:
    if using_herdr():
        require_herdr()
    else:
        require_worker_runtime()
    run_dir = require_run_dir(args.run_dir)
    tab_ids = list(dict.fromkeys(
        resource["tab"] for resource in read_state(run_dir)["resources"] if resource.get("tab")
    ))
    failures: list[str] = []
    cleanup_evidence: list[str] = []
    for resource in read_state(run_dir)["resources"]:
        if resource.get("execution") not in ("acpx-agentfs", "acpx-vm"):
            continue
        # Teardown work is attempted only while an owned resource is still registered, so a repeat
        # cleanup of a torn-down attempt does not re-report absent resources as failures. The absence
        # audit then runs on every path, which is what makes convergence observable.
        if Path(str(resource.get("attempt_dir", ""))).exists() or Path(str(resource.get("acpx_cancel_script", ""))).is_file():
            failures.extend(abort_acpx_attempt(run_dir, resource))
        try:
            cleanup_evidence.append(str(verify_cleanup_absence(run_dir, resource)))
        except DelegateError as error:
            failures.append(str(error))
    for tab_id in tab_ids:
        try:
            close_created_tab(run_dir, tab_id)
        except DelegateError as error:
            failures.append(str(error))
    if not failures:
        failures.extend(remove_run_tree(run_dir, run_dir / "acpx"))
    if failures:
        raise DelegateError("\n".join(failures))
    print(json.dumps({"cleaned": str(run_dir), "cleanupEvidence": cleanup_evidence}, sort_keys=True))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    init_parser = commands.add_parser("init")
    init_parser.add_argument("run_label", nargs="?", default="delegate")
    init_parser.set_defaults(handler=command_init)

    start_parser = commands.add_parser("start")
    start_parser.add_argument("run_dir")
    start_parser.add_argument("role")
    start_parser.add_argument("selector", nargs="?")
    start_parser.add_argument("task_file", nargs="?")
    start_parser.add_argument("--policy", help="friendly frozen policy label")
    start_parser.add_argument("--policy-digest", default="")
    start_parser.add_argument("--tier", help="effective frozen tier")
    start_parser.add_argument("--chain", help="ordered comma-separated frozen model chain")
    start_parser.add_argument("--model", help="exact model lock (never falls back)")
    start_parser.add_argument("--reason", help="required reason for an exact model lock")
    start_parser.add_argument("--thinking")
    start_parser.add_argument("--session", help="true or false")
    start_parser.add_argument("--node", help="exact Delegate Graph node")
    start_parser.add_argument('--vm-operations', action='store_true')
    start_parser.add_argument("--command-json", help="structured operational command with executable, args, and cwd")
    start_parser.add_argument("--host-services-json", help="JSON array of host services resolved for this platform by op=dispatch")
    start_parser.add_argument("--run-id", help="Delegate Graph run ID")
    start_parser.add_argument("--operation-id", help="Delegate Graph operation ID")
    start_parser.add_argument("--owned-paths-json", help="JSON array of graph-owned paths")
    start_parser.add_argument("--ignored-paths-json", help="JSON array of overlay paths discarded without export or violation; defaults to no ignored paths")
    start_parser.add_argument("--access-mode", choices=("read-only", "owned-write"), help="persisted graph operation access mode; legacy launches default to read-only except implement/source_search")
    start_parser.add_argument("--workspace-mode", choices=("repository", "home"), default="repository", help="home: the run's working directory is the operator's home workspace; every change in it is owned, placed without Git and undoable")
    start_parser.add_argument("--model-attempt", type=int, default=0)
    start_parser.add_argument("--transient-attempt", type=int, default=0)
    start_parser.add_argument("--fallback-reason")
    start_parser.add_argument('--workspace-tools', action='store_true')
    start_parser.add_argument('--vm-nat', action='store_true')
    start_parser.add_argument('--vm-dns')
    start_parser.add_argument("--vm-generation", help="required prepared VM manifest digest")
    start_parser.add_argument("--vm-images", help="require diskless VM execution with pinned images from this directory")
    start_parser.add_argument("--vm-review-revision", help="frozen evidence-only review digest")
    start_parser.add_argument("--vm-review-report", default=None, help="private marked review report binding JSON")
    start_parser.add_argument("--vm-submission-verification", action="store_true")
    start_parser.add_argument("--vm-read-budget", default=None, help="frozen repository read byte budget")
    start_parser.add_argument("--no-terminal", action="store_true", help="disable ACP terminal capability for evidence-only review")
    start_parser.add_argument("--task-file", dest="task_file_option")
    start_parser.set_defaults(handler=command_start)

    wait_parser = commands.add_parser("wait")
    wait_parser.add_argument("run_dir")
    wait_parser.add_argument("agent_name")
    # How long to wait for the worker's result file; without it the wait is WAIT_TIMEOUT_MS. Automatic
    # collection passes its own bound, because it only calls once a completion signal was seen.
    wait_parser.add_argument("--timeout-ms", type=int, default=None)
    wait_parser.set_defaults(handler=command_wait)

    cleanup_parser = commands.add_parser("cleanup")
    cleanup_parser.add_argument("run_dir")
    cleanup_parser.set_defaults(handler=command_cleanup)
    return parser


def main(transport: str | None = None) -> None:
    global ACTIVE_TRANSPORT
    if transport is not None:
        if transport not in {"headless", "herdr"}:
            fail(f"unsupported delegate transport {transport}")
        ACTIVE_TRANSPORT = transport
    args = build_parser().parse_args()
    try:
        args.handler(args)
    except DelegateError as error:
        fail(str(error))


if __name__ == "__main__":
    main()
