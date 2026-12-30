"""Command line interface and the JSON bridge used by the service adapter.

Exit codes are part of the contract:

===  ==============================================================
0    analysis finished and is complete
1    usage error, internal error, or a repository that cannot be read
2    analysis finished but is incomplete (a limit was hit, a file could
     not be parsed, imports could not be followed)
3    the target is not a git repository, or the requested base is missing
===  ==============================================================

Exit code 0 never means "the change is safe": it means the analysis ran to
completion. Recommended tests are a priority order, not a permission to skip the
rest of the suite.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import config as config_module
from . import impact, query, report
from .cache import Cache
from .discovery import scan
from .errors import TestImpactError, UsageError
from .gitdiff import GitFailure
from .store import load_infos

EXIT_OK = 0
EXIT_ERROR = 1
EXIT_INCOMPLETE = 2
EXIT_REPOSITORY = 3


def _common_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--repo", default=".", help="repository to analyse (default: current directory)")
    parser.add_argument("--json", action="store_true", help="print the canonical JSON value instead of text")
    parser.add_argument("--cache-dir", default=None, help="enable the on-disk cache in this directory")
    parser.add_argument("--no-cache", action="store_true", help="ignore --cache-dir for this run")
    parser.add_argument("--max-files", type=int, default=None, help="stop after this many files")
    parser.add_argument("--max-seconds", type=float, default=None, help="stop after this many seconds")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="test-impact",
        description="Explainable static test impact analysis for Python/pytest repositories.",
        epilog=(
            "exit codes: 0 complete, 1 error, 2 incomplete analysis, 3 not a git repository. "
            "Exit code 0 means the analysis completed, not that the change is safe."
        ),
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    analyze = subparsers.add_parser(
        "analyze",
        help="recommend tests for the current changes",
        description="Recommend tests that statically depend on the changed files.",
    )
    _common_options(analyze)
    analyze.add_argument("--base", default=None, help="compare against this commit instead of HEAD")
    analyze.add_argument("--changed", nargs="*", default=None, help="explicit list of changed paths")
    analyze.add_argument("--depth", type=int, default=6, help="maximum import hops (default: 6)")

    graph = subparsers.add_parser(
        "graph",
        help="inspect the dependency graph around one module",
        description="Show what a module imports, or what imports it.",
    )
    _common_options(graph)
    graph.add_argument("module", help="dotted module name or repository-relative .py path")
    graph.add_argument("--reverse", action="store_true", help="show dependents instead of dependencies")
    graph.add_argument("--depth", type=int, default=3, help="maximum hops (default: 3)")

    doctor = subparsers.add_parser(
        "doctor",
        help="report configuration and resolution problems",
        description="Print the resolved configuration and everything the analyser could not follow.",
    )
    _common_options(doctor)

    cache = subparsers.add_parser("cache", help="manage the optional on-disk cache")
    cache.add_argument("--cache-dir", required=True, help="cache directory to clear")
    cache.add_argument("--repo", default=".", help="repository the cache belongs to")
    cache.add_argument("--json", action="store_true", help="print JSON")

    return parser


def _apply_overrides(config: config_module.ProjectConfig, args: argparse.Namespace) -> None:
    if getattr(args, "max_files", None):
        config.max_files = int(args.max_files)
    if getattr(args, "max_seconds", None):
        config.max_seconds = float(args.max_seconds)


def _cache_dir(args: argparse.Namespace) -> Path | None:
    if getattr(args, "no_cache", False):
        return None
    value = getattr(args, "cache_dir", None)
    return Path(value).expanduser().resolve() if value else None


def _run_analyze(args: argparse.Namespace) -> int:
    repo = Path(args.repo).expanduser().resolve()
    config = config_module.load(repo)
    _apply_overrides(config, args)

    result = impact.analyze(
        repo,
        base=args.base,
        changed=args.changed,
        max_depth=args.depth,
        project_config=config,
        cache_dir=_cache_dir(args),
    )
    payload = result.to_dict()
    print(json.dumps(payload, indent=2) if args.json else report.render_analysis(payload))
    if any(problem.get("code") == "git_error" for problem in payload.get("problems", [])):
        return EXIT_REPOSITORY
    return EXIT_OK if result.complete else EXIT_INCOMPLETE


def _run_graph(args: argparse.Namespace) -> int:
    repo = Path(args.repo).expanduser().resolve()
    config = config_module.load(repo)
    _apply_overrides(config, args)
    result = query.graph_query(
        repo,
        args.module,
        direction="dependents" if args.reverse else "dependencies",
        depth=args.depth,
        project_config=config,
    )
    print(json.dumps(result, indent=2) if args.json else report.render_graph(result))
    return EXIT_OK if result.get("complete", True) else EXIT_INCOMPLETE


def _run_doctor(args: argparse.Namespace) -> int:
    import time

    started = time.monotonic()
    repo = Path(args.repo).expanduser().resolve()
    config = config_module.load(repo)
    _apply_overrides(config, args)
    infos, complete, widening, problems, scanned = load_infos(repo, config, started)
    cache_dir = _cache_dir(args)
    payload = {
        "repository": str(repo),
        "config": config.as_dict(),
        "scannedFiles": len(scanned.files),
        "testFiles": len(scanned.test_files),
        "modules": len({module for module in scanned.file_map.values() if module}),
        "complete": complete,
        "problems": problems,
        "unresolved": [],
        "widening": widening,
        "cacheDir": str(cache_dir) if cache_dir else None,
    }
    from .impact import build_context

    context = build_context(repo, config, infos, scanned, {}, (complete, widening, problems))
    payload["unresolved"] = context.unresolved
    complete = complete and not context.problems and not config.problems and not context.unresolved
    payload["complete"] = complete
    print(json.dumps(payload, indent=2) if args.json else report.render_doctor(payload))
    return EXIT_OK if complete else EXIT_INCOMPLETE


def _run_cache(args: argparse.Namespace) -> int:
    repo = Path(args.repo).expanduser().resolve()
    cache = Cache.for_repository(Path(args.cache_dir).expanduser().resolve(), repo)
    cache.clear()
    payload = {"cleared": str(cache.path)}
    print(json.dumps(payload) if args.json else f"cleared {cache.path}")
    return EXIT_OK


def dispatch(args: argparse.Namespace) -> int:
    try:
        if args.command == "analyze":
            return _run_analyze(args)
        if args.command == "graph":
            return _run_graph(args)
        if args.command == "doctor":
            return _run_doctor(args)
        if args.command == "cache":
            return _run_cache(args)
    except GitFailure as failure:
        print(f"error: {failure.message}", file=sys.stderr)
        if failure.detail:
            print(f"  {failure.detail}", file=sys.stderr)
        return EXIT_REPOSITORY
    except TestImpactError as error:
        print(f"error: {error.message}", file=sys.stderr)
        return EXIT_ERROR
    except OSError as error:
        print(f"error: {error}", file=sys.stderr)
        return EXIT_ERROR
    raise UsageError(f"unknown command {args.command}")


# --------------------------------------------------------------------------- #
# JSON bridge: one request on stdin, one response on stdout, no other output.
# --------------------------------------------------------------------------- #


def run_bridge() -> int:
    try:
        request = json.loads(sys.stdin.read() or "{}")
    except ValueError as error:
        print(json.dumps({"ok": False, "error": {"code": "bad_request", "message": str(error)}}))
        return EXIT_OK

    try:
        result = _bridge_handle(request)
        print(json.dumps({"ok": True, "result": result, "text": _bridge_text(request, result)}))
        return EXIT_OK
    except GitFailure as failure:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": {"code": "git_error", "message": failure.message, "detail": failure.detail},
                }
            )
        )
        return EXIT_OK
    except TestImpactError as error:
        print(json.dumps({"ok": False, "error": error.to_dict()}))
        return EXIT_OK
    except Exception as error:  # noqa: BLE001 - the bridge must always answer
        print(
            json.dumps(
                {"ok": False, "error": {"code": "internal_error", "message": f"{type(error).__name__}: {error}"}}
            )
        )
        return EXIT_OK


def _bridge_text(request: dict, result: dict) -> str:
    """The same text the CLI prints, so the tool and the CLI cannot diverge."""

    command = str(request.get("command", "analyze"))
    if command == "analyze":
        return report.render_analysis(result)
    if command == "graph":
        return report.render_graph(result)
    if command == "doctor":
        return report.render_doctor(result)
    if command == "cache-clean":
        return f"cleared {result.get('cleared', '')}"
    return ""


def _bridge_handle(request: dict) -> dict:
    command = str(request.get("command", "analyze"))
    raw_repo = str(request.get("repo") or ".")
    if raw_repo.startswith("~"):
        raise UsageError("Tilde expansion is forbidden in sandboxed mode")
    repo = Path(raw_repo).resolve()

    if command == "analyze":
        config = config_module.load(repo)
        if request.get("maxFiles"):
            config.max_files = int(request["maxFiles"])
        if request.get("maxSeconds"):
            config.max_seconds = float(request["maxSeconds"])
        cache_dir = Path(str(request["cacheDir"])).resolve() if request.get("cacheDir") else None
        analysis = impact.analyze(
            repo,
            base=request.get("base") or None,
            changed=request.get("changed"),
            max_depth=int(request.get("depth") or 6),
            project_config=config,
            cache_dir=cache_dir,
        )
        return analysis.to_dict()

    if command == "graph":
        config = config_module.load(repo)
        return query.graph_query(
            repo,
            str(request.get("module") or ""),
            direction=str(request.get("direction") or "dependencies"),
            depth=int(request.get("depth") or 3),
            project_config=config,
        )

    if command == "doctor":
        config = config_module.load(repo)
        import time

        started = time.monotonic()
        infos, complete, widening, problems, scanned = load_infos(repo, config, started)
        context = impact.build_context(repo, config, infos, scanned, {}, (complete, widening, problems))
        return {
            "repository": str(repo),
            "config": config.as_dict(),
            "scannedFiles": len(scanned.files),
            "testFiles": len(scanned.test_files),
            "modules": len({module for module in scanned.file_map.values() if module}),
            "complete": complete and not context.unresolved and not config.problems and not problems,
            "problems": problems + [p.to_dict() for p in config.problems],
            "unresolved": context.unresolved,
        }

    if command == "cache-clean":
        cache_dir = request.get("cacheDir")
        if not cache_dir:
            raise UsageError("cacheDir is required")
        cache = Cache.for_repository(Path(str(cache_dir)).resolve(), repo)
        cache.clear()
        return {"cleared": str(cache.path)}

    raise UsageError(f"unknown bridge command: {command}")


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if "--bridge" in argv:
        return run_bridge()
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exit_error:  # argparse already printed the reason
        return int(exit_error.code or 0)
    return dispatch(args)
