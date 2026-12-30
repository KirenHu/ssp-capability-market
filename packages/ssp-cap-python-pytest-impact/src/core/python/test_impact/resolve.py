"""Module name resolution: dotted import -> file on disk.

The project's own code is never imported. A module index is built by walking the
configured source roots, and every import statement is resolved by name against
that index. Three outcomes matter and are kept distinct:

* ``resolved``  — exactly one local file matches;
* ``external``  — no local file matches and no local package shares the top-level
  name, so it is almost certainly a third-party or stdlib module;
* ``unresolved`` — the top-level package is local but the submodule is missing, or
  the import is relative in a way that cannot be honoured.

The last case must not be silently treated as "no dependency".
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from .parse import ImportRef

RESOLVED = "resolved"
EXTERNAL = "external"
UNRESOLVED = "unresolved"
AMBIGUOUS = "ambiguous"
DYNAMIC = "dynamic"
REMOVED = "removed"


@dataclass(frozen=True)
class Resolution:
    status: str
    target: str | None = None
    candidates: tuple[str, ...] = ()
    detail: str = ""

    def to_dict(self) -> dict:
        return {
            "status": self.status,
            "target": self.target,
            "candidates": list(self.candidates),
            "detail": self.detail,
        }


@dataclass
class ModuleIndex:
    """Dotted module name <-> repository-relative file path."""

    repo: Path
    roots: list[str]
    modules: dict[str, str] = field(default_factory=dict)
    packages: set[str] = field(default_factory=set)
    package_dirs: set[str] = field(default_factory=set)
    top_level: set[str] = field(default_factory=set)
    ambiguous: dict[str, list[str]] = field(default_factory=dict)
    removed: dict[str, str] = field(default_factory=dict)

    @classmethod
    def build(cls, repo: Path, roots: list[str], file_map: dict[str, str]) -> "ModuleIndex":
        """Build the index from {relative posix path: module name}."""

        index = cls(repo=repo, roots=roots)
        for relative, module in file_map.items():
            if module in index.modules and index.modules[module] != relative:
                index.ambiguous.setdefault(module, [index.modules[module]]).append(relative)
                continue
            index.modules[module] = relative
            if Path(relative).name == "__init__.py":
                index.packages.add(module)
                index.package_dirs.add(str(Path(relative).parent).replace("\\", "/"))
            index.top_level.add(module.split(".", 1)[0])
        return index

    def base_dir_of(self, path: str) -> str:
        """The directory pytest would insert on sys.path for this file.

        Rootdir insertion adds the first ancestor that is *not* a package, so
        ``tests/conftest.py`` may import ``support.db`` even though the file lives
        at ``tests/support/db.py``.
        """

        directory = str(Path(path.replace("\\", "/")).parent).replace("\\", "/")
        if directory in {"", "."}:
            return ""
        while directory and directory != "." and directory in self.package_dirs:
            parent = str(Path(directory).parent).replace("\\", "/")
            if parent == directory:
                break
            directory = "" if parent == "." else parent
        return "" if directory == "." else directory

    def mark_removed(self, module: str, path: str) -> None:
        self.removed[module] = path
        self.top_level.add(module.split(".", 1)[0])

    def path_of(self, module: str) -> str | None:
        return self.modules.get(module) or self.removed.get(module)

    def package_of(self, module: str) -> str:
        """Package that relative imports inside `module` are anchored to."""

        if module in self.packages:
            return module
        return module.rsplit(".", 1)[0] if "." in module else ""

    def resolve(self, importer: str | None, ref: ImportRef, importer_file: str | None = None) -> Resolution:
        candidates: list[str] = []

        if ref.kind == "dynamic":
            if ref.module and ".".join([ref.module]) in self.modules:
                return Resolution(RESOLVED, target=ref.module)
            return Resolution(DYNAMIC, detail="import target computed at run time")

        if ref.kind == "import":
            candidates.append(ref.module or "")
        else:
            candidates.extend(self._from_candidates(importer or "", ref))

        # Rootdir insertion: a test file or conftest may import a sibling module by
        # its directory-relative name (`from support.db import x`), which does not
        # exist as a top-level package.
        if importer_file and not ref.level:
            base = self.base_dir_of(importer_file)
            if base:
                prefix = base.replace("/", ".")
                candidates.extend(f"{prefix}.{name}" for name in list(candidates) if name)

        candidates = [name for name in candidates if name]
        if not candidates:
            return Resolution(UNRESOLVED, detail="empty import target")

        for name in candidates:
            if name in self.removed:
                return Resolution(REMOVED, target=name, detail="module deleted or renamed in this change")
            if name in self.ambiguous:
                paths = sorted({self.modules.get(name, "")} | set(self.ambiguous[name]))
                return Resolution(AMBIGUOUS, target=name, candidates=tuple(p for p in paths if p))
            if name in self.modules:
                return Resolution(RESOLVED, target=name)

        head = candidates[0].split(".", 1)[0]
        local_namespace = head in self.top_level or any(
            (self.repo / root / head).exists() for root in self.roots
        )
        if not local_namespace:
            return Resolution(EXTERNAL, detail="no local module with this name")
        return Resolution(UNRESOLVED, detail=f"{candidates[0]} is local-looking but no file matches")

    def _from_candidates(self, importer: str, ref: ImportRef) -> list[str]:
        # An absolute import is resolved from the top level; only a relative one
        # (level > 0) is anchored to the importing module's package. Anchoring
        # absolute imports to the importer is the classic way to turn every
        # `from app.core import x` inside tests/ into a bogus `tests.app.core`.
        if ref.level:
            base = self.package_of(importer)
            for _ in range(ref.level - 1):
                if not base:
                    break
                base = base.rsplit(".", 1)[0] if "." in base else ""
            if not base:
                return []
        else:
            base = ""

        if ref.module:
            prefix = f"{base}.{ref.module}" if base else ref.module
        else:
            prefix = base
        if ref.name:
            return [f"{prefix}.{ref.name}" if prefix else ref.name, prefix]
        return [prefix]
