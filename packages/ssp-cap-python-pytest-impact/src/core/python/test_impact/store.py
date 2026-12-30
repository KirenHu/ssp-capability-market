"""File parsing with an optional cache in front of it.

Parsing is the expensive half of the analysis, so it is the half worth caching.
The cache stores *parsed facts* (imports and their line numbers), never analysis
results: a changed dependency graph must never be served from a stale entry.

Cache correctness is proved by a test that runs the same analysis twice, with and
without a cache directory, and compares the canonical JSON.
"""

from __future__ import annotations

import time
from pathlib import Path

from .cache import Cache
from .config import ProjectConfig, is_test_file
from .constants import CONFIGURATION_CHANGE, UNRESOLVED_DEPENDENCY
from .discovery import scan
from .parse import ImportRef, FileInfo, parse_file


def info_to_dict(info: FileInfo) -> dict:
    def refs(items: list[ImportRef]) -> list[dict]:
        return [
            {
                "lineno": item.lineno,
                "kind": item.kind,
                "module": item.module,
                "name": item.name,
                "level": item.level,
                "raw": item.raw,
            }
            for item in items
        ]

    return {
        "path": info.path,
        "module": info.module,
        "imports": refs(info.imports),
        "dynamic_imports": refs(info.dynamic_imports),
        "pytest_plugins": list(info.pytest_plugins),
        "defines_pytest_hooks": info.defines_pytest_hooks,
        "syntax_error": info.syntax_error,
        "syntax_error_line": info.syntax_error_line,
    }


def info_from_dict(payload: dict) -> FileInfo:
    def refs(items: list[dict]) -> list[ImportRef]:
        return [
            ImportRef(
                lineno=int(item.get("lineno", 0)),
                kind=str(item.get("kind", "import")),
                module=item.get("module"),
                name=item.get("name"),
                level=int(item.get("level", 0)),
                raw=str(item.get("raw", "")),
            )
            for item in items
        ]

    return FileInfo(
        path=str(payload.get("path", "")),
        module=payload.get("module"),
        imports=refs(payload.get("imports", [])),
        dynamic_imports=refs(payload.get("dynamic_imports", [])),
        pytest_plugins=[str(item) for item in payload.get("pytest_plugins", [])],
        defines_pytest_hooks=bool(payload.get("defines_pytest_hooks", False)),
        syntax_error=payload.get("syntax_error"),
        syntax_error_line=int(payload.get("syntax_error_line", 0)),
    )


def load_infos(
    repo: Path,
    config: ProjectConfig,
    started: float,
    cache: Cache | None = None,
    config_hash: str = "",
) -> tuple[dict[str, FileInfo], bool, list[dict], list[dict], object]:
    """Parse every scanned file once, optionally through the cache.

    Returns (infos, complete, widening, problems, scan).
    """

    infos: dict[str, FileInfo] = {}
    widening: list[dict] = []
    problems: list[dict] = []
    complete = True

    scanned = scan(repo, config)
    if cache is not None:
        cache.load()

    for relative in scanned.files:
        if time.monotonic() - started > config.max_seconds:
            complete = False
            widening.append(
                {
                    "target": ", ".join(config.testpaths) or ".",
                    "evidence": CONFIGURATION_CHANGE,
                    "reason": "time_limit",
                    "detail": f"stopped after {config.max_seconds:g}s while parsing",
                }
            )
            break

        absolute = repo / relative
        cached = cache.get(absolute, relative, config_hash) if cache is not None else None
        if cached is not None:
            try:
                info = info_from_dict(cached)
            except (TypeError, ValueError, AttributeError):
                cached = None
        if cached is None:
            try:
                source = absolute.read_text(encoding="utf-8", errors="replace")
            except OSError as error:
                complete = False
                widening.append({"target": ", ".join(config.testpaths) or ".", "reason": "unreadable_file", "detail": relative})
                problems.append({"code": "unreadable_file", "message": str(error), "path": relative})
                continue
            info = parse_file(relative, source)
            if cache is not None:
                signature = Cache.signature(absolute)
                if signature is not None:
                    cache.put(relative, signature, config_hash, info_to_dict(info))

        infos[relative] = info
        if info.syntax_error:
            problems.append(
                {
                    "code": "syntax_error",
                    "message": info.syntax_error,
                    "path": relative,
                    "line": info.syntax_error_line,
                }
            )
            widening.append(
                {
                    "target": ", ".join(config.testpaths) or ".",
                    "evidence": UNRESOLVED_DEPENDENCY,
                    "reason": "syntax_error",
                    "detail": f"{relative}:{info.syntax_error_line}: {info.syntax_error}",
                }
            )

    if cache is not None:
        cache.save()
    return infos, complete, widening, problems, scanned


__all__ = ["info_to_dict", "info_from_dict", "load_infos", "is_test_file"]
