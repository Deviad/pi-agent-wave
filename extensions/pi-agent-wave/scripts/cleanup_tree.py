"""Descriptor-relative removal for supervisor-validated Wave directories only."""
from pathlib import Path
import os
import shutil
import sys


def remove_run_tree(root: Path, target: Path) -> list[str]:
    """Never re-open a validated ancestor by name during recursive deletion."""
    if (not root.is_absolute() or root == root.parent or root not in target.parents
            or ".." in target.parts or not shutil.rmtree.avoids_symlink_attacks
            or sys.version_info < (3, 11) or not hasattr(os, "O_NOFOLLOW")):
        return [f"refusing to remove {target}: safe directory-relative cleanup unavailable"]
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        parent = os.open(root.anchor, flags)
        try:
            for component in target.parent.parts[1:]:
                child = os.open(component, flags, dir_fd=parent)
                os.close(parent)
                parent = child
            shutil.rmtree(target.name, dir_fd=parent)
        finally:
            os.close(parent)
    except FileNotFoundError:
        return []
    except OSError as error:
        return [f"refusing to remove {target}: {error}"]
    return []


def remove_graph_child(parent: Path, name: str) -> None:
    if not name or name in (".", "..") or Path(name).name != name or "\\" in name:
        raise ValueError("invalid graph child")
    if parent.name in ("evidence", "failures"):
        pass
    elif parent.name == "runs" or parent == Path("/tmp").resolve():
        if not name.startswith("delegate-graph-herdr-") or name == "delegate-graph-herdr-":
            raise ValueError("invalid run name")
    else:
        raise ValueError("invalid graph parent")
    failures = remove_run_tree(parent, parent / name)
    if failures:
        raise SystemExit(failures[0])


if __name__ == "__main__":
    _, directory, child_name = sys.argv
    remove_graph_child(Path(directory), child_name)
