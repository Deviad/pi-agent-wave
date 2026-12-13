"""Offline Docker Desktop boundary rehearsal. No worker credentials or workspace mounts."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import tempfile
import uuid


def docker(*args: str, data: bytes = b"") -> bytes:
    return subprocess.run([cli, "--context", "desktop-linux", *args], input=data,
                          stdout=subprocess.PIPE, check=True, timeout=30).stdout


def rehearse(image: str) -> None:
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise ValueError("an explicit local image ID is required")
    info = json.loads(docker("image", "inspect", image))[0]
    if info["Id"] != image or info["Config"].get("Volumes"):
        raise ValueError("unexpected image or image volumes")
    name = "wave-probe-" + uuid.uuid4().hex
    with tempfile.TemporaryDirectory(prefix="wave-guest-") as temp:
        sentinel = Path(temp) / "keep"
        sentinel.write_bytes(b"host-only")
        command = '''set -eu
        test "$(id -u)" != 0
        test ! -e /var/run/docker.sock
        test ! -e "$1"
        test ! -w /
        mkdir -p "$HOME" /tmp/repo
        cat > /tmp/repo/screen.py
        printf 'edited\\n' >> /tmp/repo/screen.py
        printf scratch > "$HOME/probe"
        rm "$HOME/probe"
        cat /tmp/repo/screen.py'''
        cid = docker("create", "--name", name, "--pull=never", "-i", "--network=none",
                     "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777",
                     "--user", "65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                     "--pids-limit=32", "--memory=64m", "--cpus=1", "--env", "HOME=/tmp/home",
                     "--entrypoint", "/bin/sh", image, "-c", command, "probe", str(sentinel)).decode().strip()
        if not re.fullmatch(r"[0-9a-f]{64}", cid):
            raise RuntimeError("unknown container identity")
        try:
            created = json.loads(docker("inspect", cid))[0]
            host = created["HostConfig"]
            if (created["Mounts"] or host["Binds"] or host["Privileged"] or not host["ReadonlyRootfs"]
                    or host["NetworkMode"] != "none" or created["Image"] != image):
                raise RuntimeError("unexpected guest configuration")
            result = docker("start", "-ai", cid, data=b"screen\n")
            state = json.loads(docker("inspect", cid))[0]["State"]
            if state["Status"] != "exited" or state["ExitCode"] != 0 or result != b"screen\nedited\n":
                raise RuntimeError("guest did not return the expected edit and exit cleanly")
        finally:
            docker("rm", "-f", cid)
        if docker("ps", "-aq", "--filter", "id=" + cid).strip() or sentinel.read_bytes() != b"host-only":
            raise RuntimeError("disposal or host sentinel check failed")
        print("PASS: disposable offline guest; edit returned, host sentinel intact, container absent")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--docker", required=True)
    parser.add_argument("--image", required=True)
    args = parser.parse_args()
    cli = args.docker
    rehearse(args.image)
