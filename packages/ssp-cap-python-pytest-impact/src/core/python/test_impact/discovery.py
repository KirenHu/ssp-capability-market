"""Repository walking: which files exist, what module each one is, and what a test is.

Module names come from the source roots, not from the repository root: a file at
``src/pkg/mod.py`` is ``pkg.mod`` when ``src`` is a root, and ``src.pkg.mod`` would
be wrong. When a file is covered by more than one root the deepest root wins,
because that is the one the import system would actually see.
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass, field
from pathlib import Path

from .config import ProjectConfig, excluded_directory, is_test_file


@dataclass
class Scan:
    repo: Path
    files: list[str] = field(default_factory=list)  # repo-relative posix paths
    file_map: dict[str, str] = field(default_factory=dict)  # path -> dotted module
    module_files: dict[str, str] = field(default_factory=dict)  # dotted module -> path
    test_files: list[str] = field(default_factory=list)
    conftests: list[str] = field(default_factory=list)
    roots: list[str] = field(default_factory=list)
    truncated: bool = False
    scanned: int = 0

    def module_of(self, path: str) -> str | None:
        return self.file_map.get(path)


def _normalise_root(root: str) -> str:
    value = root.replace("\\", "/").strip()
    while value.startswith("./"):
        value = value[2:]
    return value.rstrip("/") or "."


def _module_name(relative: str, root: str) -> str | None:
    path = Path(relative)
    if path.suffix != ".py":
        return None
    if root == ".":
        stem = relative
    else:
        prefix = f"{root}/"
        if not relative.startswith(prefix):
            return None
        stem = relative[len(prefix):]
    stem = stem[:-3]  # drop .py
    parts = [part for part in stem.split("/") if part]
    if parts and parts[-1] == "__init__":
        parts.pop()
    if not parts:
        return None
    return ".".join(parts)


def _best_root(relative: str, roots: list[str]) -> str | None:
    best: str | None = None
    for root in roots:
        if root == "." or relative == root or relative.startswith(f"{root}/"):
            if best is None or len(root) > len(best):
                best = root
    return best


def scan(repo: Path, config: ProjectConfig) -> Scan:
    """Walk the repository once; every later stage works on the result."""

    repo = repo.resolve()
    roots = [_normalise_root(root) for root in config.source_roots] or ["."]
    test_roots = [_normalise_root(root) for root in config.test_roots] or ["."]

    started = time.monotonic()
    found: list[str] = []
    truncated = False

    for dirpath, dirnames, filenames in os.walk(repo, topdown=True, followlinks=False):
        if time.monotonic() - started > config.max_seconds:
            truncated = True
            break
        if any((Path(dirpath) / name).is_symlink() or getattr(Path(dirpath) / name, "is_junction", lambda: False)() for name in dirnames):
            truncated = True
        dirnames[:] = sorted(name for name in dirnames if not excluded_directory(name, config) and not (Path(dirpath) / name).is_symlink() and not getattr(Path(dirpath) / name, "is_junction", lambda: False)())
        for name in sorted(filenames):
            if not name.endswith(".py"):
                continue
            absolute = Path(dirpath) / name
            if absolute.is_symlink() or not absolute.resolve().is_relative_to(repo):
                truncated = True
                continue
            try:
                relative = absolute.relative_to(repo).as_posix()
            except ValueError:  # pragma: no cover - walk should stay inside
                continue
            if len(found) >= config.max_files:
                truncated = True
                break
            found.append(relative)
        if len(found) >= config.max_files and truncated:
            break

    result = Scan(repo=repo, roots=roots, truncated=truncated, scanned=len(found))
    result.files = found

    for relative in found:
        root = _best_root(relative, roots)
        if root is None:
            if (is_test_file(Path(relative).name, config) or Path(relative).name == "conftest.py") and _under(relative, test_roots):
                root = "."
            else:
                continue
        module = _module_name(relative, root)
        if module is None:
            continue
        result.file_map[relative] = module
        result.module_files.setdefault(module, relative)
        if Path(relative).name == "conftest.py":
            result.conftests.append(relative)
        if is_test_file(Path(relative).name, config) and _under(relative, test_roots):
            result.test_files.append(relative)

    return result


def _under(relative: str, roots: list[str]) -> bool:
    for root in roots:
        if root == "." or relative == root or relative.startswith(f"{root}/"):
            return True
    return False
