"""Impact analysis: changes in, ranked tests out, with the evidence for each pick.

The selection rule is deliberately narrow and written down:

1. the changed file *is* a test -> run it;
2. a changed ``conftest.py`` -> every test in its directory and below;
3. a changed pytest configuration file -> the configured test paths;
4. otherwise walk the reverse import graph from the changed module and stop at
   test files.

Everything the walk cannot see becomes a *widening* item, never a silent omission.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from pathlib import Path

from . import config as config_module
from . import gitdiff
from .cache import Cache
from .constants import (
    CHANGED_TEST,
    CONFIGURATION_CHANGE,
    DIRECT_IMPORT,
    EVIDENCE_RANK,
    NAMING_HINT,
    PYTEST_CONFIG_FILES,
    PYTEST_SCOPE,
    TRANSITIVE_IMPORT,
    UNRESOLVED_DEPENDENCY,
)
from .discovery import Scan, _normalise_root
from .graph import Edge, Graph
from .parse import FileInfo
from .resolve import AMBIGUOUS, REMOVED, RESOLVED, UNRESOLVED, ModuleIndex
from .store import load_infos

__all__ = [
    "Analysis",
    "Context",
    "Recommendation",
    "analyze",
    "build_context",
    "module_for_path",
    "under",
    "CHANGED_TEST",
    "DIRECT_IMPORT",
    "TRANSITIVE_IMPORT",
    "PYTEST_SCOPE",
    "CONFIGURATION_CHANGE",
    "NAMING_HINT",
    "UNRESOLVED_DEPENDENCY",
]


@dataclass
class Recommendation:
    test: str
    evidence: str
    path: list[str] = field(default_factory=list)
    note: str = ""

    def to_dict(self) -> dict:
        data = {"test": self.test, "evidence": self.evidence, "path": list(self.path)}
        if self.note:
            data["note"] = self.note
        return data


@dataclass
class Analysis:
    repository: str
    complete: bool = True
    elapsed_ms: int = 0
    scanned_files: int = 0
    parsed_files: int = 0
    test_files: int = 0
    changes: gitdiff.ChangeSet | None = None
    recommended: list[Recommendation] = field(default_factory=list)
    widening: list[dict] = field(default_factory=list)
    unassociated: list[dict] = field(default_factory=list)
    unresolved: list[dict] = field(default_factory=list)
    problems: list[dict] = field(default_factory=list)
    config: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "repository": self.repository,
            "analysis": {
                "complete": self.complete,
                "elapsedMs": self.elapsed_ms,
                "scannedFiles": self.scanned_files,
                "parsedFiles": self.parsed_files,
                "testFiles": self.test_files,
            },
            "changeSource": self.changes.to_dict() if self.changes else None,
            "recommended": [item.to_dict() for item in self.recommended],
            "widening": list(self.widening),
            "unassociated": list(self.unassociated),
            "unresolved": list(self.unresolved),
            "problems": list(self.problems),
            "config": self.config,
        }


@dataclass
class Context:
    """Everything derived from the current tree."""

    repo: Path
    scan: Scan
    index: ModuleIndex
    graph: Graph
    infos: dict[str, FileInfo]
    unresolved: list[dict]
    problems: list[dict]
    widening: list[dict]
    complete: bool


def module_for_path(path: str, roots: list[str]) -> str | None:
    """Dotted module for a repo-relative path, using the configured roots."""

    normalised = path.replace("\\", "/")
    for root in sorted(roots, key=len, reverse=True):
        if root != "." and not (normalised == root or normalised.startswith(f"{root}/")):
            continue
        stem = normalised if root == "." else normalised[len(root) + 1:]
        if not stem.endswith(".py"):
            return None
        parts = [part for part in stem[:-3].split("/") if part]
        if parts and parts[-1] == "__init__":
            parts.pop()
        return ".".join(parts) if parts else None
    return None


def under(path: str, directory: str) -> bool:
    directory = directory.replace("\\", "/")
    return directory == "." or path == directory or path.startswith(f"{directory}/")


def _roots(config: config_module.ProjectConfig) -> list[str]:
    return [_normalise_root(root) for root in config.source_roots] or ["."]


def build_context(
    repo: Path,
    config: config_module.ProjectConfig,
    infos: dict[str, FileInfo],
    scanned: Scan,
    removed: dict[str, str],
    limits: tuple[bool, list[dict], list[dict]],
) -> Context:
    """Build the module index and the import graph from parsed files."""

    complete, widening, problems = limits
    if scanned.truncated:
        complete = False
        widening = widening + [
            {
                "target": ", ".join(config.testpaths) or ".",
                "evidence": CONFIGURATION_CHANGE,
                "reason": "file_limit",
                "detail": f"scan incomplete: limit, elapsed time, or linked paths excluded ({len(scanned.files)} files)",
            }
        ]

    index = ModuleIndex.build(repo, scanned.roots, dict(scanned.file_map))
    for module, path in removed.items():
        index.mark_removed(module, path)

    graph = Graph()
    unresolved: list[dict] = []

    for relative in scanned.files:
        info = infos.get(relative)
        module = scanned.file_map.get(relative)
        if info is None or module is None:
            continue
        if info.defines_pytest_hooks:
            unresolved.append({"file": relative, "line": 0, "kind": "pytest_hook", "detail": "pytest hook may alter collection or execution"})
        for ref in info.imports:
            resolution = index.resolve(module, ref, relative)
            if resolution.target and resolution.status in {RESOLVED, REMOVED}:
                graph.add(Edge(source=module, target=resolution.target, file=relative, line=ref.lineno))
                if resolution.status == REMOVED:
                    unresolved.append(
                        {
                            "file": relative,
                            "line": ref.lineno,
                            "kind": "import_of_removed_module",
                            "detail": f"{ref.describe()} -> {resolution.target} no longer exists",
                        }
                    )
            elif resolution.status == UNRESOLVED:
                unresolved.append(
                    {
                        "file": relative,
                        "line": ref.lineno,
                        "kind": "unresolved_import",
                        "detail": f"{ref.describe()} -> {resolution.detail}",
                    }
                )
            elif resolution.status == AMBIGUOUS:
                unresolved.append(
                    {
                        "file": relative,
                        "line": ref.lineno,
                        "kind": "ambiguous_import",
                        "detail": f"{ref.describe()} -> {', '.join(resolution.candidates)}",
                    }
                )
        for ref in info.dynamic_imports:
            unresolved.append(
                {"file": relative, "line": ref.lineno, "kind": "dynamic_import", "detail": ref.describe()}
            )
        for plugin in info.pytest_plugins:
            unresolved.append(
                {
                    "file": relative,
                    "line": 1,
                    "kind": "pytest_plugins",
                    "detail": f"pytest_plugins loads {plugin!r} at run time",
                }
            )

    return Context(
        repo=repo,
        scan=scanned,
        index=index,
        graph=graph,
        infos=infos,
        unresolved=unresolved,
        problems=problems,
        widening=widening,
        complete=complete,
    )


def analyze(
    repo: Path,
    *,
    base: str | None = None,
    changed: list[str] | None = None,
    max_depth: int = 6,
    project_config: config_module.ProjectConfig | None = None,
    cache_dir: Path | None = None,
) -> Analysis:
    started = time.monotonic()
    repo = repo.resolve()
    config = project_config or config_module.load(repo)
    result = Analysis(repository=str(repo), config=config.as_dict())

    for problem in config.problems:
        result.problems.append(problem.to_dict())
        result.widening.append(
            {
                "target": ", ".join(config.testpaths) or ".",
                "evidence": CONFIGURATION_CHANGE,
                "reason": "unsupported_option",
                "detail": problem.message,
            }
        )

    try:
        changes = gitdiff.collect(repo, base=base, explicit=changed)
    except gitdiff.GitFailure as failure:
        # The change set is unavailable, not empty: represent that explicitly so a
        # caller can never mistake "git failed" for "nothing changed".
        result.complete = False
        result.changes = gitdiff.ChangeSet(
            kind="unavailable",
            repository=str(repo),
            base=base,
            changes=[],
            problems=[{"code": "git_error", "message": failure.message, "detail": failure.detail}],
        )
        result.problems.append({"code": "git_error", "message": failure.message, "detail": failure.detail})
        result.elapsed_ms = int((time.monotonic() - started) * 1000)
        return result
    result.changes = changes

    roots = _roots(config)
    removed: dict[str, str] = {}
    for change in changes.changes:
        if change.status == "D" and change.path:
            module = module_for_path(change.path, roots)
            if module:
                removed[module] = change.path
        elif change.status == "R" and change.old_path:
            module = module_for_path(change.old_path, roots)
            if module:
                removed[module] = change.old_path

    cache = Cache.for_repository(cache_dir, repo) if cache_dir is not None else None
    config_hash = Cache.hash_config(config.as_dict()) if cache is not None else ""
    infos, complete, widening, problems, scanned = load_infos(
        repo, config, started, cache=cache, config_hash=config_hash
    )
    context = build_context(repo, config, infos, scanned, removed, (complete, widening, problems))

    result.widening.extend(context.widening)

    if context.unresolved and changes.changes:
        result.widening.append({
            "target": ", ".join(config.testpaths) or ".",
            "evidence": UNRESOLVED_DEPENDENCY,
            "reason": "dynamic_import_in_changed_package" if any(i["kind"] in {"dynamic_import", "pytest_plugins"} for i in context.unresolved) else "unresolved_dependencies",
            "detail": "Unresolved or dynamic dependencies may cross package boundaries; run the full configured scope.",
        })
    result.unresolved = context.unresolved
    result.problems.extend(context.problems)
    result.scanned_files = len(context.scan.files)
    result.test_files = len(context.scan.test_files)
    result.parsed_files = len(context.infos)
    result.complete = context.complete and not result.problems and not context.unresolved

    recommendations: dict[str, Recommendation] = {}
    changed_paths = {change.path for change in changes.changes}
    covered: set[str] = set()

    def recommend(test: str, evidence: str, path: list[str], note: str = "") -> None:
        if test not in context.scan.test_files:
            return
        existing = recommendations.get(test)
        if existing is None:
            recommendations[test] = Recommendation(test=test, evidence=evidence, path=path, note=note)
            return
        if EVIDENCE_RANK.get(evidence, 9) < EVIDENCE_RANK.get(existing.evidence, 9):
            existing.evidence = evidence
            existing.path = path
            existing.note = note

    for test in config.always_run:
        if test in context.scan.test_files:
            recommend(test, CONFIGURATION_CHANGE, [test], "configured always_run test")
        else:
            result.complete = False
            result.widening.append({"target": ", ".join(config.testpaths) or ".", "reason": "always_run_not_found", "detail": test})

    for change in changes.changes:
        if change.path in context.scan.test_files:
            recommend(change.path, CHANGED_TEST, [change.path], "the test file itself changed")
            covered.add(change.path)

    for conftest in (path for path in context.scan.conftests if path in changed_paths):
        directory = str(Path(conftest).parent).replace("\\", "/")
        for test in context.scan.test_files:
            if under(test, directory):
                recommend(test, PYTEST_SCOPE, [conftest, test], "conftest.py in this directory changed")
        covered.add(conftest)

    config_changes = sorted(changed_paths & PYTEST_CONFIG_FILES)
    if config_changes:
        covered.update(config_changes)
        for test in context.scan.test_files:
            recommend(test, CONFIGURATION_CHANGE, [config_changes[0], test], "pytest configuration changed")
        result.widening.append(
            {
                "target": ", ".join(config.testpaths) or ".",
                "evidence": CONFIGURATION_CHANGE,
                "reason": "pytest_configuration_changed",
                "detail": "test discovery options may have changed; the configured scope is recommended in full",
            }
        )

    depth_limit = max(1, int(max_depth))
    for change in changes.changes:
        module = context.scan.file_map.get(change.path) or module_for_path(change.path, context.scan.roots)
        if module is None:
            result.unassociated.append(
                {
                    "path": change.path,
                    "reason": "not a Python module under a configured source root",
                    "namingHints": _test_hint(change.path, context.scan.test_files),
                }
            )
            continue

        reached: dict[str, list[str]] = {}
        pairs = context.graph.importers_of(module, depth=depth_limit)
        visited = {module} | {neighbour for neighbour, _ in pairs}
        # A walk that stops at the depth limit may have missed a test that sits one
        # hop further; say so instead of presenting a short list as complete.
        truncated = any(
            len(chain) - 1 >= depth_limit and any(
                parent not in visited for parent in context.graph.reverse_neighbours(neighbour)
            )
            for neighbour, chain in pairs
        )
        if truncated:
            result.widening.append(
                {
                    "target": ", ".join(config.testpaths) or ".",
                    "evidence": UNRESOLVED_DEPENDENCY,
                    "reason": "depth_limit_reached",
                    "detail": f"{change.path}: import chain reached the {depth_limit}-hop limit with more "
                    "importers beyond it",
                }
            )
        for neighbour, chain_modules in pairs:
            target_file = context.index.path_of(neighbour)
            chain = [context.index.path_of(node) or node for node in chain_modules]
            if target_file in context.scan.test_files:
                reached[target_file] = chain
            elif target_file in context.scan.conftests:
                directory = str(Path(target_file).parent).replace("\\", "/")
                for test in context.scan.test_files:
                    if under(test, directory):
                        reached.setdefault(test, chain + [test])

        for test, chain in reached.items():
            depth = len(chain) - 1
            evidence = DIRECT_IMPORT if depth <= 1 else TRANSITIVE_IMPORT
            note = ""
            if any(Path(item).name == "conftest.py" for item in chain[:-1]):
                evidence = PYTEST_SCOPE
                note = "reached through conftest.py"
            recommend(test, evidence, chain, note)

        if not reached:
            if change.path not in covered:
                result.unassociated.append(
                    {
                        "path": change.path,
                        "reason": "no test statically reaches this module",
                        "namingHints": _test_hint(change.path, context.scan.test_files),
                    }
                )
        else:
            covered.add(change.path)

    for change in changes.changes:
        if change.path.endswith("/__init__.py") or not change.path.endswith(".py"):
            result.widening.append({"target": ", ".join(config.testpaths) or ".", "reason": "implicit_or_data_dependency", "detail": f"{change.path}: package initialization or non-Python inputs may affect tests outside explicit imports"})
        if change.status == "D":
            result.widening.append(
                {
                    "target": ", ".join(config.testpaths) or ".",
                    "evidence": UNRESOLVED_DEPENDENCY,
                    "reason": "deleted_file",
                    "detail": f"{change.path} was deleted; importers are only partly recoverable",
                }
            )
        elif change.status == "R":
            result.widening.append(
                {
                    "target": ", ".join(config.testpaths) or ".",
                    "evidence": UNRESOLVED_DEPENDENCY,
                    "reason": "renamed_file",
                    "detail": f"{change.old_path} -> {change.path}; a rename is analysed as delete plus add",
                }
            )

    if not context.scan.test_files:
        result.complete = False
        result.widening.append(
            {
                "target": ".",
                "evidence": CONFIGURATION_CHANGE,
                "reason": "no_tests_discovered",
                "detail": "no file matched the configured python_files under the test roots",
            }
        )

    if any(item.get("reason") == "depth_limit_reached" for item in result.widening):
        result.complete = False
    result.recommended = sorted(recommendations.values(), key=lambda item: item.test)
    _dedupe_widening(result)
    result.elapsed_ms = int((time.monotonic() - started) * 1000)
    return result


def _test_hint(changed: str, tests: list[str]) -> list[str]:
    """Weak hints for files no import path reached; never used as a recommendation."""

    stem = Path(changed).stem
    if stem in {"__init__", "conftest", "setup"}:
        return []
    return [test for test in tests if stem and stem in Path(test).stem]


def _dedupe_widening(result: Analysis) -> None:
    seen: set[tuple[str, str, str]] = set()
    unique: list[dict] = []
    for item in result.widening:
        key = (item.get("target", ""), item.get("reason", ""), item.get("detail", ""))
        if key in seen:
            continue
        seen.add(key)
        unique.append(item)
    result.widening = unique
