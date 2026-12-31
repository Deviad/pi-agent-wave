"""Offline unit tests for scripts/bootstrap_vm_images.py (stdlib only, zero network)."""
import copy
import gzip
import hashlib
import io
import os
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
import importlib.util
_spec = importlib.util.spec_from_file_location("bootstrap_vm_images", ROOT / "scripts" / "bootstrap_vm_images.py")
bootstrap = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bootstrap)


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def make_ar(members: list[tuple[str, bytes]]) -> bytes:
    out = io.BytesIO()
    out.write(b"!<arch>\n")
    for name, data in members:
        hdr = f"{name:<16}{0:<12}{0:<6}{0:<6}{0o100644:<8}{len(data):<10}`\n"
        out.write(hdr.encode("ascii"))
        out.write(data)
        if len(data) % 2 == 1:
            out.write(b"\n")
    return out.getvalue()


def make_tar_xz(entries: dict[str, bytes]) -> bytes:
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as tf:
        for name, data in entries.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    import lzma
    return lzma.compress(raw.getvalue())


class FakeResponse:
    def __init__(self, body: bytes, url: str, final_url: str | None = None):
        self._buf = io.BytesIO(body)
        self._url = url
        self._final = final_url or url

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def geturl(self) -> str:
        return self._final

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class RecordingOpener:
    def __init__(self, bodies: dict[str, bytes], overrides: dict[str, tuple[bytes, str]] | None = None):
        self.bodies = bodies
        self.overrides = overrides or {}
        self.calls: list[str] = []

    def __call__(self, url: str, timeout: int = 0):
        self.calls.append(url)
        if url in self.overrides:
            body, final_url = self.overrides[url]
            return FakeResponse(body, url, final_url)
        if url not in self.bodies:
            raise AssertionError(f"unexpected network fetch: {url}")
        return FakeResponse(self.bodies[url], url)


def synthetic_fixtures() -> tuple[dict, dict, dict[str, bytes]]:
    """Small deterministic upstream bodies plus matching pins and output specs."""
    kernel_bytes = b"synthetic-arm64-kernel-image" * 32
    deb_data = io.BytesIO()
    with tarfile.open(fileobj=deb_data, mode="w:xz") as tf:
        info = tarfile.TarInfo("./boot/vmlinuz-6.8.0-147-generic")
        info.size = len(gzip.compress(kernel_bytes))
        tf.addfile(info, io.BytesIO(gzip.compress(kernel_bytes)))
    deb = make_ar([
        ("debian-binary", b"2.0\n"),
        ("control.tar.xz", b"control"),
        ("data.tar.xz", deb_data.getvalue()),
    ])
    rootfs = b"synthetic rootfs tarball bytes" * 64
    node_bin = b"synthetic node binary\x00\xff" * 128
    node_tar = make_tar_xz({"node-v24.21.0-linux-arm64/bin/node": node_bin})

    pip_wheel_entries = {"pip/__init__.py": b"__version__ = '26.2.2'\n", "pip/__main__.py": b"pass\n"}
    # Synthetic flit_core backend wheel: pure-Python zip imported from sys.argv[1] in subprocess.
    flit_src = (
        "import zipfile\n"
        "def build_wheel(out_dir):\n"
        "    name = 'pip-26.2.2-py3-none-any.whl'\n"
        "    with zipfile.ZipFile(out_dir + '/' + name, 'w') as z:\n"
        "        z.writestr('pip/__init__.py', \"__version__ = '26.2.2'\\n\")\n"
        "        z.writestr('pip/__main__.py', 'pass\\n')\n"
        "    return name\n"
    ).encode()
    flit_w = io.BytesIO()
    with zipfile.ZipFile(flit_w, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("flit_core/__init__.py", b"")
        z.writestr("flit_core/buildapi.py", flit_src)
    flit_bytes = flit_w.getvalue()

    sdist_b = io.BytesIO()
    with tarfile.open(fileobj=sdist_b, mode="w:gz") as tf:
        info = tarfile.TarInfo("pip-26.2.2/pyproject.toml")
        data = b"[build-system]\nrequires = ['flit_core']\n"
        info.size = len(data)
        tf.addfile(info, io.BytesIO(data))
    pip_sdist = sdist_b.getvalue()

    # Reference pip.whl built once by running the same normalization on a reference build so pin is exact.
    from zipfile import ZipInfo
    norm = io.BytesIO()
    raw_w = io.BytesIO()
    with zipfile.ZipFile(raw_w, "w") as z:
        for k, v in pip_wheel_entries.items():
            z.writestr(k, v)
    with zipfile.ZipFile(raw_w) as zin, zipfile.ZipFile(norm, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zout:
        for info in zin.infolist():
            ni = ZipInfo(info.filename, date_time=bootstrap.PIP_WHEEL_DATE_TIME)
            ni.compress_type = info.compress_type
            ni.external_attr = info.external_attr
            ni.create_system = info.create_system
            ni.extra = info.extra
            ni.internal_attr = info.internal_attr
            zout.writestr(ni, zin.read(info.filename), compress_type=info.compress_type, compresslevel=6)
    pip_whl = norm.getvalue()

    outputs = {
        "Image": {"kind": "kernel", "sources": ("kernel-deb",), "sha256": sha256(kernel_bytes), "size": len(kernel_bytes), "mode": 0o600},
        "noble-server-cloudimg-arm64-root.tar.xz": {"kind": "copy", "sources": ("rootfs",), "sha256": sha256(rootfs), "size": len(rootfs), "mode": 0o600},
        "node-v24.21.0-linux-arm64.tar.xz": {"kind": "copy", "sources": ("node-tar",), "sha256": sha256(node_tar), "size": len(node_tar), "mode": 0o600},
        "node": {"kind": "node", "sources": ("node-tar",), "sha256": sha256(node_bin), "size": len(node_bin), "mode": 0o755},
        "pip.whl": {"kind": "pip", "sources": ("pip-sdist", "flit-wheel"), "sha256": sha256(pip_whl), "size": len(pip_whl), "mode": 0o600},
    }
    urls = {
        "kernel-deb": "https://example.invalid/kernel.deb",
        "rootfs": "https://example.invalid/rootfs.tar.xz",
        "node-tar": "https://example.invalid/node.tar.xz",
        "pip-sdist": "https://example.invalid/pip.tar.gz",
        "flit-wheel": "https://example.invalid/flit_core.whl",
    }
    payloads = {
        "kernel-deb": deb,
        "rootfs": rootfs,
        "node-tar": node_tar,
        "pip-sdist": pip_sdist,
        "flit-wheel": flit_bytes,
    }
    downloads = {
        k: {"url": u, "sha256": sha256(payloads[k]), "size": len(payloads[k]), "filename": u.rsplit("/", 1)[-1]}
        for k, u in urls.items()
    }
    bodies = {u: payloads[k] for k, u in urls.items()}
    return outputs, downloads, bodies


class BootstrapTests(unittest.TestCase):
    def test_default_opener_sends_descriptive_user_agent_and_https_url(self):
        captured = []
        class DummyResp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
        def fake_urlopen(req, timeout=0):
            captured.append((req.full_url, req.get_header("User-agent"), timeout))
            return DummyResp()
        with mock.patch.object(bootstrap, "urlopen", fake_urlopen):
            with bootstrap._default_opener("https://example.invalid/f", timeout=30):
                pass
        self.assertEqual(captured, [("https://example.invalid/f", bootstrap.USER_AGENT, 30)])

    def test_production_pins_and_urls_are_immutable_and_https(self):
        self.assertEqual(set(bootstrap.OUTPUT_NAMES), {
            "Image", "noble-server-cloudimg-arm64-root.tar.xz", "node",
            "node-v24.21.0-linux-arm64.tar.xz", "pip.whl",
        })
        for key, spec in bootstrap.DOWNLOADS.items():
            self.assertTrue(spec["url"].startswith("https://"), (key, spec["url"]))
            self.assertNotIn("/current/", spec["url"])
            self.assertEqual(len(spec["sha256"]), 64)
            self.assertGreater(spec["size"], 0)
        self.assertEqual(bootstrap.OUTPUTS["pip.whl"]["sha256"], "8128bd946c871c9e7bc3855b370ca17fb1c0155242a9800e38ea634a063046eb")
        self.assertEqual(bootstrap.OUTPUTS["Image"]["sha256"], "ce78832564a2705c98d474fe487f11dbd6823eb0c5f5c162ebf1e760089b504f")
        self.assertEqual(bootstrap.OUTPUTS["node"]["mode"], 0o755)

    def test_resolve_destination_precedence_and_rejections(self):
        with tempfile.TemporaryDirectory() as td:
            env = {"PI_WAVE_VM_IMAGES": "/abs/custom", "HOME": td}
            self.assertEqual(bootstrap.resolve_destination("/explicit", env), Path("/explicit"))
            self.assertEqual(bootstrap.resolve_destination(None, env), Path("/abs/custom"))
            self.assertEqual(bootstrap.resolve_destination(None, {"HOME": td}), Path(td) / ".cache" / "pi-agent-wave")
            for bad_env in [{"PI_WAVE_VM_IMAGES": "rel/path", "HOME": td}, {"PI_WAVE_VM_IMAGES": "", "HOME": td}]:
                with self.assertRaises(bootstrap.BootstrapError):
                    bootstrap.resolve_destination(None, bad_env)
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.resolve_destination("relative/dir", {"HOME": td})
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.resolve_destination(None, {"PI_WAVE_VM_IMAGES": "   ", "HOME": td})

    def test_dry_run_makes_zero_network_calls_and_writes_nothing(self):
        outputs, downloads, bodies = synthetic_fixtures()
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "images"
            opener = RecordingOpener(bodies)
            r = bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener, apply=False)
            self.assertFalse(r["applied"])
            self.assertEqual(set(r["needed"]), set(outputs))
            self.assertEqual(opener.calls, [])
            self.assertFalse(dest.exists())

    def test_full_apply_derives_exact_pinned_bytes_modes_and_cleans_staging(self):
        outputs, downloads, bodies = synthetic_fixtures()
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "cache"
            opener = RecordingOpener(bodies)
            r = bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener, apply=True)
            self.assertTrue(r["applied"])
            self.assertEqual(stat_mode(dest), 0o700)
            for name, meta in outputs.items():
                data = (dest / name).read_bytes()
                self.assertEqual(sha256(data), meta["sha256"], name)
                self.assertEqual(len(data), meta["size"], name)
                self.assertEqual(stat_mode(dest / name), meta["mode"], name)
            self.assertTrue((dest / "node").stat().st_mode & 0o111)
            self.assertEqual(sorted(p.name for p in dest.iterdir()), sorted(outputs.keys()))
            # Every upstream URL fetched at most once (node tarball shared by node + node tarball).
            self.assertEqual(len(opener.calls), 5)
            self.assertEqual(len(set(opener.calls)), 5)

    def test_second_apply_skips_valid_files_and_fetches_only_missing(self):
        outputs, downloads, bodies = synthetic_fixtures()
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "cache"
            bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=RecordingOpener(bodies), apply=True)
            before = {n: ((dest / n).stat().st_ino, (dest / n).stat().st_mtime_ns) for n in outputs}
            (dest / "node").write_bytes(b"corrupted")
            opener2 = RecordingOpener(bodies)
            r2 = bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener2, apply=True)
            self.assertEqual(r2["needed"], ["node"])
            self.assertEqual(opener2.calls, [downloads["node-tar"]["url"]])
            for n, key in before.items():
                if n != "node":
                    self.assertEqual(((dest / n).stat().st_ino, (dest / n).stat().st_mtime_ns), key, n)
            opener3 = RecordingOpener(bodies)
            bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener3, apply=True)
            self.assertEqual(opener3.calls, [])

    def test_hash_mismatch_and_size_overflow_abort_without_clobbering_or_staging_leftovers(self):
        outputs, downloads, bodies = synthetic_fixtures()
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "cache"
            # Derive all outputs once so pre-existing valid files must survive a later failed run.
            bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=RecordingOpener(bodies), apply=True)
            good_node = (dest / "node").read_bytes()
            # Corrupt Image + cause pip wheel hash mismatch by overriding flit wheel body
            (dest / "Image").write_bytes(b"broken")
            (dest / "pip.whl").write_bytes(b"broken pip too")
            bad_flit = b"tampered wheel"
            opener = RecordingOpener(bodies, overrides={downloads["flit-wheel"]["url"]: (bad_flit, downloads["flit-wheel"]["url"])})
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener, apply=True)
            self.assertEqual((dest / "node").read_bytes(), good_node)
            self.assertEqual((dest / "Image").read_bytes(), b"broken")  # unchanged on failed run
            self.assertEqual((dest / "pip.whl").read_bytes(), b"broken pip too")  # unchanged on failed run
            self.assertEqual(sorted(p.name for p in dest.iterdir()), sorted(outputs.keys()))

            # Size overflow from server
            (dest / "node").unlink()
            big = bodies[downloads["node-tar"]["url"]] + b"x" * 100
            opener_over = RecordingOpener(bodies, overrides={downloads["node-tar"]["url"]: (big, downloads["node-tar"]["url"])})
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener_over, apply=True)
            self.assertFalse((dest / "node").exists())
            self.assertEqual(sorted(p.name for p in dest.iterdir()), sorted(n for n in outputs if n != "node"))

    def test_non_https_url_and_https_to_http_redirect_are_refused(self):
        outputs, downloads, bodies = synthetic_fixtures()
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "cache"
            dl = copy.deepcopy(downloads)
            dl["rootfs"]["url"] = "http://insecure.invalid/rootfs.tar.xz"
            opener = RecordingOpener(bodies)
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.provision(dest, outputs=outputs, downloads=dl, opener=opener, apply=True)
            self.assertEqual(opener.calls, [])  # refused before network

            dl2 = copy.deepcopy(downloads)
            opener2 = RecordingOpener(bodies, overrides={
                dl2["rootfs"]["url"]: (bodies[dl2["rootfs"]["url"]], "http://insecure.invalid/redirected.tar.xz"),
            })
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.provision(dest, outputs=outputs, downloads=dl2, opener=opener2, apply=True)

    def test_symlink_target_is_refused_before_network(self):
        outputs, downloads, bodies = synthetic_fixtures()
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "cache"
            dest.mkdir()
            outside = Path(td) / "outside"
            outside.write_bytes(b"untouched")
            (dest / "Image").symlink_to(outside)
            opener = RecordingOpener(bodies)
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener, apply=True)
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.provision(dest, outputs=outputs, downloads=downloads, opener=opener, apply=False)
            self.assertEqual(opener.calls, [])
            self.assertEqual(outside.read_bytes(), b"untouched")

    def test_apply_refuses_root(self):
        outputs, downloads, bodies = synthetic_fixtures()
        with tempfile.TemporaryDirectory() as td:
            with mock.patch("os.geteuid", return_value=0):
                with self.assertRaises(bootstrap.BootstrapError):
                    bootstrap.provision(Path(td) / "c", outputs=outputs, downloads=downloads, opener=RecordingOpener(bodies), apply=True)
            self.assertFalse((Path(td) / "c").exists())

    def test_corrupt_deb_magic_rejected(self):
        outputs, downloads, bodies = synthetic_fixtures()
        dl = copy.deepcopy(downloads)
        bad_deb = b"not an ar archive"
        dl["kernel-deb"]["sha256"] = sha256(bad_deb)
        dl["kernel-deb"]["size"] = len(bad_deb)
        bodies2 = dict(bodies)
        bodies2[dl["kernel-deb"]["url"]] = bad_deb
        with tempfile.TemporaryDirectory() as td:
            dest = Path(td) / "cache"
            with self.assertRaises(bootstrap.BootstrapError):
                bootstrap.provision(dest, outputs=outputs, downloads=dl, opener=RecordingOpener(bodies2), apply=True)
            self.assertFalse((dest / "Image").exists())
            self.assertFalse(any(p.name.startswith(".bootstrap-") for p in dest.iterdir()))


def stat_mode(p: Path) -> int:
    return p.stat().st_mode & 0o777


if __name__ == "__main__":
    unittest.main()
