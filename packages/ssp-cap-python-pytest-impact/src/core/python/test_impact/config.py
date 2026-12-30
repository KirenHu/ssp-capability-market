"""Project configuration, read without executing project code.

pytest itself merges several files with a fixed precedence. This module mirrors
that precedence for the options that change *which tests exist* (``testpaths``,
``python_files``, ``norecursedirs``), and records everything else that would
change collection as a problem instead of silently ignoring it — an ignored
option is exactly how a "precise" answer becomes a wrong one.
"""

from __future__ import annotations

import configparser
import fnmatch
import shlex
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_PYTHON_FILES = ["test_*.py", "*_test.py"]
DEFAULT_MAX_FILES = 20000
DEFAULT_MAX_SECONDS = 60.0

# pytest precedence, highest first.
PYTEST_SOURCES = [
    ("pytest.ini", "ini", "pytest"),
    ("pyproject.toml", "toml", "tool.pytest.ini_options"),
    ("tox.ini", "ini", "pytest"),
    ("setup.cfg", "ini", "tool:pytest"),
]

# Options that change collection in ways a static file walk cannot reproduce.
UNSUPPORTED_COLLECTION_OPTIONS = {
    "addopts": ("-p", "--ignore", "-k", "--deselect", "--rootdir", "--confcutdir", "--pyargs"),
    "pythonpath": (),
}


@dataclass
class Problem:
    code: str
    message: str
    path: str = ""
    line: int = 0

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "path": self.path, "line": self.line}


@dataclass
class ProjectConfig:
    repo: Path
    testpaths: list[str] = field(default_factory=list)
    python_files: list[str] = field(default_factory=list)
    norecursedirs: list[str] = field(default_factory=list)
    source_roots: list[str] = field(default_factory=list)
    test_roots: list[str] = field(default_factory=list)
    excludes: list[str] = field(default_factory=list)
    extra_paths: list[str] = field(default_factory=list)
    always_run: list[str] = field(default_factory=list)
    max_files: int = DEFAULT_MAX_FILES
    max_seconds: float = DEFAULT_MAX_SECONDS
    cache_dir: str | None = None
    config_files: list[str] = field(default_factory=list)
    pytest_source: str | None = None
    problems: list[Problem] = field(default_factory=list)

    def as_dict(self) -> dict:
        return {
            "files": list(self.config_files),
            "pytestSource": self.pytest_source,
            "testpaths": list(self.testpaths),
            "pythonFiles": list(self.python_files),
            "sourceRoots": list(self.source_roots),
            "testRoots": list(self.test_roots),
            "excludes": list(self.excludes),
            "extraPaths": list(self.extra_paths),
            "alwaysRun": list(self.always_run),
            "maxFiles": self.max_files,
            "maxSeconds": self.max_seconds,
            "cacheDir": self.cache_dir,
            "problems": [problem.to_dict() for problem in self.problems],
        }


def _as_list(value: object) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        # ini values are newline separated; a comma is not a pytest separator.
        return shlex.split(value, comments=True)
    if isinstance(value, (list, tuple)):
        return [str(item).strip() for item in value if str(item).strip()]
    return [str(value)]


def _read_ini(path: Path, section: str) -> dict[str, str]:
    parser = configparser.ConfigParser(interpolation=None, strict=False)
    parser.read(path, encoding="utf-8")
    if not parser.has_section(section):
        return {}
    return {key: value for key, value in parser.items(section)}


def _read_toml_section(path: Path, dotted: str) -> dict:
    try:
        if path.is_symlink():
            raise ValueError(f"configuration is a symbolic link: {path.name}")
        with path.open("rb") as handle:
            data = tomllib.load(handle)
    except FileNotFoundError:
        return {}
    node: object = data
    for part in dotted.split("."):
        if not isinstance(node, dict) or part not in node:
            return {}
        node = node[part]
    return node if isinstance(node, dict) else {}


def _pytest_options(repo: Path, problems: list[Problem]) -> tuple[dict[str, str], str | None, list[str]]:
    """Return the winning pytest options, the file they came from, and files read."""

    files_read: list[str] = []
    for name, kind, section in PYTEST_SOURCES:
        path = repo / name
        if path.is_symlink():
            raise ValueError(f"configuration is a symbolic link: {name}")
        if not path.is_file():
            continue
        options = _read_ini(path, section) if kind == "ini" else {
            key: value for key, value in _read_toml_section(path, section).items()
        }
        files_read.append(name)
        if not options and name != "pytest.ini":
            continue
        normalised = {key: (value if isinstance(value, str) else value) for key, value in options.items()}
        return normalised, name, files_read
    return {}, None, files_read


def _check_collection_options(options: dict[str, object], source: str, problems: list[Problem]) -> None:
    for option, forbidden in UNSUPPORTED_COLLECTION_OPTIONS.items():
        value = options.get(option)
        if value is None:
            continue
        text = " ".join(_as_list(value)) if not isinstance(value, str) else value
        hits = [token for token in forbidden if token in text] if forbidden else ([option] if text else [])
        if hits:
            problems.append(
                Problem(
                    code="unsupported_option",
                    message=f"{option} in {source} contains {', '.join(hits)}; collection cannot be reproduced statically",
                    path=source,
                )
            )


def _load(repo: Path) -> ProjectConfig:
    """Read the project's configuration. Never raises on malformed project files."""

    repo = repo.resolve()
    problems: list[Problem] = []
    config = ProjectConfig(repo=repo)

    options, source, files_read = _pytest_options(repo, problems)
    config.config_files.extend(files_read)
    config.pytest_source = source

    if options:
        _check_collection_options(options, source or "pytest config", problems)
        config.testpaths = _as_list(options.get("testpaths"))
        python_files = _as_list(options.get("python_files"))
        config.python_files = python_files or list(DEFAULT_PYTHON_FILES)
        config.norecursedirs = _as_list(options.get("norecursedirs"))
    else:
        config.python_files = list(DEFAULT_PYTHON_FILES)

    project_options = _read_toml_section(repo / "pyproject.toml", "tool.test-impact")
    if project_options:
        config.source_roots = _as_list(project_options.get("source_roots"))
        config.test_roots = _as_list(project_options.get("test_roots"))
        config.excludes = _as_list(project_options.get("exclude"))
        config.extra_paths = _as_list(project_options.get("extra_paths"))
        config.always_run = _as_list(project_options.get("always_run"))
        if "max_files" in project_options:
            config.max_files = int(project_options["max_files"])
        if "max_seconds" in project_options:
            config.max_seconds = float(project_options["max_seconds"])
        cache_dir = project_options.get("cache_dir")
        config.cache_dir = str(cache_dir) if cache_dir else None

    if not config.source_roots:
        if (repo / "src").is_dir():
            config.source_roots = ["src"]
        config.source_roots.append(".") if not config.source_roots else None
        if "." not in config.source_roots:
            config.source_roots.append(".")
    if not config.test_roots:
        config.test_roots = list(config.testpaths) or ["."]

    for root in config.source_roots + config.test_roots:
        if not (repo / root).is_dir():
            problems.append(
                Problem(code="missing_root", message=f"configured root does not exist: {root}", path=root)
            )

    config.source_roots = list(dict.fromkeys(config.source_roots + config.extra_paths))
    for root in config.source_roots + config.test_roots:
        if not (repo / root).resolve().is_relative_to(repo):
            problems.append(Problem(code="outside_root", message=f"root is outside repository: {root}", path=root))
    config.problems = problems
    return config


def excluded_directory(name: str, config: ProjectConfig) -> bool:
    """Decide whether a directory is skipped during the walk."""

    if name in {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".git", ".hg", ".svn"}:
        return True
    if name in {"node_modules", "build", "dist", "site-packages", ".venv", "venv", "env", ".tox", ".local"}:
        return True
    if name.endswith(".egg-info"):
        return True
    for pattern in config.norecursedirs + config.excludes:
        if fnmatch.fnmatch(name, pattern):
            return True
    return False


def is_test_file(name: str, config: ProjectConfig) -> bool:
    return any(fnmatch.fnmatch(name, pattern) for pattern in config.python_files)


def load(repo: Path) -> ProjectConfig:
    try:
        result = _load(repo)
        if result.max_files <= 0 or result.max_seconds <= 0:
            raise ValueError("scan limits must be positive")
        return result
    except (OSError, ValueError, TypeError, configparser.Error) as error:
        result = ProjectConfig(repo=repo.resolve(), source_roots=["."], test_roots=["."], python_files=list(DEFAULT_PYTHON_FILES))
        result.problems.append(Problem(code="invalid_config", message=str(error)))
        return result
