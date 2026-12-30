"""Graph queries behind the `dep_graph` tool and the CLI `graph` command.

Two directions, one shape:

* ``dependencies`` — what the module imports, following edges forward;
* ``dependents`` — what imports the module, which is the direction that answers
  "why is this test related to my change".

Every returned edge names the importing file and the line the import sits on, so
the answer can be checked against the source instead of trusted.
"""

from __future__ import annotations

import time
from pathlib import Path

from . import config as config_module
from .discovery import _normalise_root
from .errors import UsageError
from .impact import build_context, module_for_path
from .store import load_infos


def _resolve_module_argument(repo: Path, config: config_module.ProjectConfig, argument: str) -> str:
    """Accept a dotted module name or a repository-relative file path."""

    value = argument.strip().replace("\\", "/")
    if not value:
        raise UsageError("a module name or file path is required")
    if value.endswith(".py"):
        roots = [_normalise_root(root) for root in config.source_roots] or ["."]
        module = module_for_path(value, roots)
        if module:
            return module
    return value


def _edge(context, source: str, target: str) -> tuple[str, int]:
    for edge in context.graph.edges:
        if edge.source == source and edge.target == target:
            return edge.file, edge.line
    return "", 0


def graph_query(
    repo: Path,
    module: str,
    *,
    direction: str = "dependencies",
    depth: int = 3,
    project_config: config_module.ProjectConfig | None = None,
) -> dict:
    if direction not in {"dependencies", "dependents"}:
        raise UsageError(f'unknown direction "{direction}"; use dependencies or dependents')

    started = time.monotonic()
    repo = repo.resolve()
    config = project_config or config_module.load(repo)
    target = _resolve_module_argument(repo, config, module)

    infos, complete, widening, problems, scanned = load_infos(repo, config, started)
    context = build_context(repo, config, infos, scanned, {}, (complete, widening, problems))

    if target not in context.index.modules and target not in context.index.removed:
        raise UsageError(f"module not found in the analysed project: {target}")

    depth = max(1, int(depth))
    pairs = (
        context.graph.imports_of(target, depth=depth)
        if direction == "dependencies"
        else context.graph.importers_of(target, depth=depth)
    )

    edges: list[dict] = []
    chain_files: set[str] = set()
    for neighbour, chain in pairs:
        # Edges always point importer -> imported. In the dependencies direction the
        # chain grows along that direction; in the dependents direction it grows
        # against it, so the last two nodes have to be swapped.
        first, second = (chain[-2], chain[-1]) if len(chain) >= 2 else (target, chain[-1])
        source, target_node = (second, first) if direction == "dependents" else (first, second)
        file_path, line = _edge(context, source, target_node)
        for node in chain:
            node_file = context.index.path_of(node)
            if node_file:
                chain_files.add(node_file)
        edges.append(
            {
                "module": neighbour,
                "path": file_path,
                "line": line,
                "chain": chain,
                "status": "resolved",
            }
        )

    unresolved = [item for item in context.unresolved if item["file"] in chain_files]
    unresolved.extend(
        item for item in context.unresolved if item["file"] == (context.index.path_of(target) or "")
    )
    seen: set[tuple[str, int, str]] = set()
    unique_unresolved: list[dict] = []
    for item in unresolved:
        key = (item["file"], item["line"], item["kind"])
        if key in seen:
            continue
        seen.add(key)
        unique_unresolved.append(item)

    return {
        "module": target,
        "direction": direction,
        "depth": depth,
        "repository": str(repo),
        "edges": edges,
        "unresolved": unique_unresolved,
        "complete": context.complete and not config.problems and not context.problems and not unique_unresolved,
    }
