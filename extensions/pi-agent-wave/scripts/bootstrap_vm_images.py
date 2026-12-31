#!/usr/bin/env python3
"""Explicitly provision the five pinned base VM artifacts for a fresh Apple-silicon Mac.

Dry-run by default (no network, no writes). Only `--apply` downloads and writes.
Never invoked automatically by dispatch, retry, settlement or default test runs.
All downloads are HTTPS and verified against immutable SHA-256 and byte-size pins
before any derived output is built; publication is atomic per file from staging.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
import zipfile

# ports.ubuntu.com returns HTTP 403 to Python-urllib's default User-Agent.
USER_AGENT = "pi-agent-wave-bootstrap/1.0"
PIP_WHEEL_DATE_TIME = (2026, 10, 25, 18, 24, 36)
PIP_SDIST_DIR_NAME = "pip-26.2.2"
KERNEL_MEMBER = "boot/vmlinuz-6.8.0-147-generic"
NODE_MEMBER = "node-v24.21.0-linux-arm64/bin/node"
CHUNK_BYTES = 1024 * 1024

DOWNLOADS = {
    "kernel-deb": {
        "url": "https://ports.ubuntu.com/ubuntu-ports/pool/main/l/linux-signed/linux-image-6.8.0-147-generic_6.8.0-147.147_arm64.deb",
        "sha256": "75159df987469ba9feb93a638a7f2a42511802fbf0f06ff891d2702bd7d3b23c",
        "size": 18313352,
        "filename": "linux-image-6.8.0-147-generic_6.8.0-147.147_arm64.deb",
    },
    "rootfs": {
        "url": "https://cloud-images.ubuntu.com/releases/noble/release-20261017/ubuntu-24.04-server-cloudimg-arm64-root.tar.xz",
        "sha256": "b68ef0444ca56ce4f00ae7e8ccfb0c553ffbc92e4a1b14ed7dd8aa18c6d68652",
        "size": 216215656,
        "filename": "noble-server-cloudimg-arm64-root.tar.xz",
    },
    "node-tar": {
        "url": "https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-arm64.tar.xz",
        "sha256": "6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2",
        "size": 30843004,
        "filename": "node-v24.21.0-linux-arm64.tar.xz",
    },
    "pip-sdist": {
        "url": "https://files.pythonhosted.org/packages/fa/e8/0842d757e483e895e670f655084cfe8b8c72580c6769a76b30b2789a0608/pip-26.2.2.tar.gz",
        "sha256": "3a8e5c800492787f33a4114ef54444546c340df428974ebba17e0fd47e11af2f",
        "size": 1863336,
        "filename": "pip-26.2.2.tar.gz",
    },
    "flit-wheel": {
        "url": "https://files.pythonhosted.org/packages/38/2a/8ea4bd54734f0fcbb507c28cb6b79d72f528e40498178a01cb35fc5d686f/flit_core-4.1.0-py3-none-any.whl",
        "sha256": "17398cdd2c38b24047a5a9c93089ec5c0bf12ec3d1469bbf69c27ed7965299db",
        "size": 45622,
        "filename": "flit_core-4.1.0-py3-none-any.whl",
    },
}

OUTPUT_NAMES = (
    "Image",
    "noble-server-cloudimg-arm64-root.tar.xz",
    "node",
    "node-v24.21.0-linux-arm64.tar.xz",
    "pip.whl",
)

OUTPUTS = {
    "Image": {
        "kind": "kernel",
        "sources": ("kernel-deb",),
        "sha256": "ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f",
        "size": 59079048,
        "mode": 0o600,
    },
    "noble-server-cloudimg-arm64-root.tar.xz": {
        "kind": "copy",
        "sources": ("rootfs",),
        "sha256": "b68ef0444ca56ce4f00ae7e8ccfb0c553ffbc92e4a1b14ed7dd8aa18c6d68652",
        "size": 216215656,
        "mode": 0o600,
    },
    "node-v24.21.0-linux-arm64.tar.xz": {
        "kind": "copy",
        "sources": ("node-tar",),
        "sha256": "6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2",
        "size": 30843004,
        "mode": 0o600,
    },
    "node": {
        "kind": "node",
        "sources": ("node-tar",),
        "sha256": "0f8949d1028f6d61506b2d5bc57e7e6fe893d7b1997509b7847294fc9c616584",
        "size": 122893672,
        "mode": 0o755,
    },
    "pip.whl": {
        "kind": "pip",
        "sources": ("pip-sdist", "flit-wheel"),
        "sha256": "8128bd946c871c9e7bc3855b370ca17fb1c0155242a9800e38ea634a063046eb",
        "size": 1819937,
        "mode": 0o600,
    },
}

_FLIT_BUILD_CODE = (
    "import sys; sys.path.insert(0, sys.argv[1]); "
    "import flit_core.buildapi as b; "
    "name = b.build_wheel(sys.argv[2]); print(name)"
)


class BootstrapError(Exception):
    """Expected configuration, download or verification failure."""


def resolve_destination(destination: str | None = None, environ: dict[str, str] | None = None) -> Path:
    env = os.environ if environ is None else environ
    if destination is not None:
        p = Path(destination)
        if not p.is_absolute():
            raise BootstrapError(f"--destination must be an absolute path, got: {destination!r}")
        return p
    val = env.get("PI_WAVE_VM_IMAGES")
    if val is not None:
        p = Path(val)
        if val == "" or not p.is_absolute():
            raise BootstrapError(f"PI_WAVE_VM_IMAGES must be a non-empty absolute path, got: {val!r}")
        return p
    home_val = env.get("HOME") if environ is not None else None
    base = Path(home_val) if home_val else Path.home()
    return base / ".cache" / "pi-agent-wave"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def file_matches(path: Path, expected_sha256: str, expected_size: int) -> bool:
    if path.is_symlink() or not path.is_file():
        return False
    try:
        if path.stat().st_size != expected_size:
            return False
        return sha256_file(path) == expected_sha256
    except OSError:
        return False


def _precheck_symlinks(dest: Path, outputs: dict) -> None:
    for name in outputs:
        p = dest / name
        if p.is_symlink():
            raise BootstrapError(f"refusing symlink at target path: {p}")


def _default_opener(url: str, timeout: int = 60):
    return urlopen(Request(url, headers={"User-Agent": USER_AGENT}), timeout=timeout)


def fetch_verified(key: str, spec: dict, dest_file: Path, opener=None) -> Path:
    open_fn = _default_opener if opener is None else opener
    if urlsplit(spec["url"]).scheme != "https":
        raise BootstrapError(f"{key}: refusing non-HTTPS URL {spec['url']}")
    dest_file.parent.mkdir(parents=True, exist_ok=True)
    h = hashlib.sha256()
    total = 0
    try:
        with open_fn(spec["url"], timeout=60) as resp:
            geturl = getattr(resp, "geturl", None)
            final_url = (geturl() if callable(geturl) else None) or spec["url"]
            if urlsplit(final_url).scheme != "https":
                raise BootstrapError(f"{key}: redirect left HTTPS ({final_url})")
            with open(dest_file, "wb") as out:
                while True:
                    chunk = resp.read(CHUNK_BYTES)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > spec["size"]:
                        raise BootstrapError(f"{key}: download exceeded expected {spec['size']} bytes")
                    out.write(chunk)
                    h.update(chunk)
                out.flush()
                os.fsync(out.fileno())
    except BootstrapError:
        raise
    except Exception as exc:
        raise BootstrapError(f"{key}: download failed ({type(exc).__name__}: {exc})") from exc
    if total != spec["size"] or h.hexdigest() != spec["sha256"]:
        raise BootstrapError(
            f"{key}: verification failed (expected {spec['size']} bytes sha256 {spec['sha256']}, "
            f"got {total} bytes sha256 {h.hexdigest()})"
        )
    return dest_file


def extract_deb_kernel(deb_path: Path, out_path: Path) -> Path:
    try:
        with open(deb_path, "rb") as f:
            if f.read(8) != b"!<arch>\n":
                raise BootstrapError("kernel deb: invalid ar global header")
            while True:
                hdr = f.read(60)
                if not hdr:
                    break
                if len(hdr) != 60 or hdr[58:60] != b"`\n":
                    raise BootstrapError("kernel deb: malformed ar member header")
                name = hdr[:16].decode("ascii", "replace").strip().rstrip("/")
                try:
                    size = int(hdr[48:58].decode("ascii").strip())
                except ValueError as exc:
                    raise BootstrapError("kernel deb: invalid ar member size") from exc
                if name == "data.tar" or name.startswith("data.tar."):
                    data = f.read(size)
                    if len(data) != size:
                        raise BootstrapError("kernel deb: truncated data.tar member")
                    if size % 2:
                        f.read(1)
                    try:
                        with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tf:
                            member = None
                            for m in tf.getmembers():
                                if m.name.lstrip("./") == KERNEL_MEMBER:
                                    member = m
                                    break
                            if member is None or not member.isfile():
                                raise BootstrapError(f"kernel deb: missing regular member {KERNEL_MEMBER}")
                            src = tf.extractfile(member)
                            if src is None:
                                raise BootstrapError(f"kernel deb: cannot read {KERNEL_MEMBER}")
                            with gzip.GzipFile(fileobj=src) as gz, open(out_path, "wb") as out:
                                shutil.copyfileobj(gz, out, length=CHUNK_BYTES)
                                out.flush()
                                os.fsync(out.fileno())
                    except (tarfile.TarError, EOFError, gzip.BadGzipFile) as exc:
                        raise BootstrapError(f"kernel deb: archive or gzip error ({exc})") from exc
                    return out_path
                f.seek(size + (size % 2), io.SEEK_CUR)
    except OSError as exc:
        raise BootstrapError(f"kernel deb: I/O error ({exc})") from exc
    raise BootstrapError("kernel deb: no data.tar member found")


def extract_tar_member(tar_path: Path, member_name: str, out_path: Path) -> Path:
    try:
        with tarfile.open(tar_path, "r:xz") as tf, open(out_path, "wb") as out:
            try:
                member = tf.getmember(member_name)
            except KeyError as exc:
                raise BootstrapError(f"archive: missing member {member_name}") from exc
            if not member.isfile():
                raise BootstrapError(f"archive: {member_name} is not a regular file")
            src = tf.extractfile(member)
            if src is None:
                raise BootstrapError(f"archive: cannot read {member_name}")
            with src:
                shutil.copyfileobj(src, out, length=CHUNK_BYTES)
            out.flush()
            os.fsync(out.fileno())
    except tarfile.TarError as exc:
        raise BootstrapError(f"archive error ({exc})") from exc
    return out_path


def build_pip_wheel(sdist_path: Path, flit_wheel_path: Path, out_path: Path, sdist_dir_name: str = PIP_SDIST_DIR_NAME) -> Path:
    work = Path(tempfile.mkdtemp(prefix=".pip-work-", dir=str(out_path.parent)))
    try:
        src_root = work / "src"
        src_root.mkdir()
        try:
            with tarfile.open(sdist_path, "r:gz") as tf:
                tf.extractall(src_root, filter="data")
        except (tarfile.TarError, OSError) as exc:
            raise BootstrapError(f"pip sdist: extraction failed ({exc})") from exc
        build_cwd = src_root / sdist_dir_name
        if not build_cwd.is_dir():
            raise BootstrapError(f"pip sdist: expected directory {sdist_dir_name} not found")
        wheel_out = work / "wheels"
        wheel_out.mkdir()
        try:
            res = subprocess.run(
                [sys.executable, "-I", "-B", "-c", _FLIT_BUILD_CODE, str(flit_wheel_path), str(wheel_out)],
                cwd=str(build_cwd),
                timeout=120,
                check=False,
                capture_output=True,
                text=True,
                shell=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise BootstrapError("pip wheel build timed out after 120 s") from exc
        if res.returncode != 0:
            raise BootstrapError(f"pip wheel build failed: {res.stderr.strip()[-400:]}")
        wheels = sorted(wheel_out.glob("*.whl"))
        if len(wheels) != 1:
            raise BootstrapError(f"pip wheel build produced {len(wheels)} wheels, expected 1")

        norm = work / "normalized.whl"
        with zipfile.ZipFile(wheels[0], "r") as zin, zipfile.ZipFile(
            norm, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6
        ) as zout:
            for info in zin.infolist():
                ni = zipfile.ZipInfo(info.filename, date_time=PIP_WHEEL_DATE_TIME)
                ni.compress_type = info.compress_type
                ni.external_attr = info.external_attr
                ni.create_system = info.create_system
                ni.extra = info.extra
                ni.internal_attr = info.internal_attr
                zout.writestr(
                    ni,
                    zin.read(info.filename),
                    compress_type=info.compress_type,
                    compresslevel=6,
                )
        shutil.copyfile(norm, out_path)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return out_path


def _derive_output(name: str, meta: dict, downloaded: dict[str, Path], out_path: Path, sdist_dir_name: str) -> None:
    kind = meta["kind"]
    if kind == "kernel":
        extract_deb_kernel(downloaded["kernel-deb"], out_path)
    elif kind == "copy":
        shutil.copyfile(downloaded[meta["sources"][0]], out_path)
    elif kind == "node":
        extract_tar_member(downloaded["node-tar"], NODE_MEMBER, out_path)
    elif kind == "pip":
        build_pip_wheel(downloaded["pip-sdist"], downloaded["flit-wheel"], out_path, sdist_dir_name)
    else:
        raise BootstrapError(f"{name}: unknown derivation kind {kind}")


def provision(
    destination: Path,
    *,
    outputs: dict = OUTPUTS,
    downloads: dict = DOWNLOADS,
    opener=None,
    apply: bool = False,
    sdist_dir_name: str = PIP_SDIST_DIR_NAME,
) -> dict:
    dest = Path(destination)
    _precheck_symlinks(dest, outputs)
    needed = [n for n in outputs if not file_matches(dest / n, outputs[n]["sha256"], outputs[n]["size"])]
    valid = [n for n in outputs if n not in needed]
    if not apply:
        return {"applied": False, "needed": needed, "valid": valid}

    if hasattr(os, "geteuid") and os.geteuid() == 0:
        raise BootstrapError("refusing to run --apply as root")

    needed_keys: list[str] = []
    for name in needed:
        for key in outputs[name]["sources"]:
            if key not in needed_keys:
                needed_keys.append(key)
    for key in needed_keys:
        if urlsplit(downloads[key]["url"]).scheme != "https":
            raise BootstrapError(f"{key}: refusing non-HTTPS URL {downloads[key]['url']}")

    dest.mkdir(parents=True, exist_ok=True)
    os.chmod(dest, 0o700)
    stage = Path(tempfile.mkdtemp(prefix=".bootstrap-", dir=str(dest)))
    try:
        dl_keys = needed_keys

        downloaded: dict[str, Path] = {}
        for key in dl_keys:
            target = stage / "dl" / downloads[key]["filename"]
            print(f"fetching {key}: {downloads[key]['url']}", flush=True)
            downloaded[key] = fetch_verified(key, downloads[key], target, opener=opener)

        built_dir = stage / "out"
        built_dir.mkdir()
        for name in needed:
            meta = outputs[name]
            out_path = built_dir / name
            print(f"deriving {name}", flush=True)
            _derive_output(name, meta, downloaded, out_path, sdist_dir_name)
            if not file_matches(out_path, meta["sha256"], meta["size"]):
                raise BootstrapError(f"{name}: derived output does not match pinned SHA-256 {meta['sha256']}")

        # Publish only after every needed output is built and hash-verified.
        for name in needed:
            out_path = built_dir / name
            os.chmod(out_path, outputs[name]["mode"])
            os.replace(out_path, dest / name)
        for name in needed:
            meta = outputs[name]
            os.chmod(dest / name, meta["mode"])
            if not file_matches(dest / name, meta["sha256"], meta["size"]):
                raise BootstrapError(f"{name}: post-publish verification failed")
        try:
            dir_fd = os.open(str(dest), os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    finally:
        shutil.rmtree(stage, ignore_errors=True)

    return {"applied": True, "needed": needed, "valid": valid}


def main(argv: list[str] | None = None, environ: dict[str, str] | None = None, opener=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="download and write missing/mismatched artifacts (default is dry-run)")
    parser.add_argument("--destination", default=None, help="absolute destination directory (default: PI_WAVE_VM_IMAGES or ~/.cache/pi-agent-wave)")
    args = parser.parse_args(argv)
    try:
        dest = resolve_destination(args.destination, environ)
        outputs = OUTPUTS
        downloads = DOWNLOADS
        result = provision(dest, outputs=outputs, downloads=downloads, opener=opener, apply=args.apply)
        print(f"{'APPLY' if args.apply else 'DRY-RUN (no network, no writes)'}: destination {dest}")
        for name, meta in outputs.items():
            status = "valid (skip)" if name in result["valid"] else "needs provisioning"
            print(f"- {name}: {status}  mode {oct(meta['mode'])}  sha256 {meta['sha256']}")
            print(f"  target: {dest / name}")
            for key in meta["sources"]:
                d = downloads[key]
                print(f"  source {key}: {d['url']}  sha256 {d['sha256']}  size {d['size']}")
        if result["valid"]:
            print(f"valid kept unchanged: {', '.join(result['valid'])}")
        if result["needed"]:
            print(f"{'provisioned' if args.apply else 'to provision with --apply'}: {', '.join(result['needed'])}")
        else:
            print("all five pinned artifacts are present and verified.")
        return 0
    except BootstrapError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
