"""AST-based import extraction.

The analysed project is never imported and never executed: this module only reads
source text and walks the standard library's AST. That is also why `conftest.py`
can be inspected without running it — its imports are data here, not behaviour.

Anything the AST cannot express statically (``importlib.import_module`` with a
computed argument, ``__import__``, ``pytest_plugins``) is recorded explicitly
instead of being dropped: an unparsed import is a reason to widen the test run,
not a reason to shrink it.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass, field


@dataclass(frozen=True)
class ImportRef:
    """One import statement, with the line it came from."""

    lineno: int
    kind: str  # "import" | "from" | "dynamic"
    module: str | None
    name: str | None
    level: int
    raw: str

    def describe(self) -> str:
        if self.kind == "import":
            return f"import {self.module}"
        if self.kind == "from":
            dots = "." * self.level
            target = f"{dots}{self.module or ''}"
            return f"from {target} import {self.name}"
        return f"dynamic import: {self.raw}"


@dataclass
class FileInfo:
    """Everything the analysis needs to know about one source file."""

    path: str
    module: str | None = None
    imports: list[ImportRef] = field(default_factory=list)
    syntax_error: str | None = None
    syntax_error_line: int = 0
    dynamic_imports: list[ImportRef] = field(default_factory=list)
    pytest_plugins: list[str] = field(default_factory=list)
    defines_pytest_hooks: bool = False


def _call_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parts = []
        current: ast.AST = node
        while isinstance(current, ast.Attribute):
            parts.append(current.attr)
            current = current.value
        if isinstance(current, ast.Name):
            parts.append(current.id)
        return ".".join(reversed(parts))
    return None


def _string_arg(node: ast.Call) -> str | None:
    for arg in node.args:
        if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
            return arg.value
    return None


def _dynamic_ref(node: ast.Call, lineno: int, aliases: dict[str, str]) -> ImportRef | None:
    name = _call_name(node.func) or ""
    head, sep, tail = name.partition(".")
    name = aliases.get(head, head) + (sep + tail if sep else "")
    if name.startswith("sys.path.") or name.startswith("sys.meta_path."):
        return ImportRef(lineno=lineno, kind="dynamic", raw=name)
    if name in {"__import__", "importlib.import_module", "import_module"}:
        target = _string_arg(node)
        if target is None or target.endswith("."):
            # A computed module name cannot be resolved without running the code.
            return ImportRef(lineno=lineno, kind="dynamic", module=None, name=None, level=0, raw=name)
        return ImportRef(lineno=lineno, kind="dynamic", module=target, name=None, level=0, raw=name)
    return None


def _pytest_plugins(node: ast.AST) -> list[str]:
    """`pytest_plugins = [...]` loads modules that are invisible to a static graph."""

    targets: list[ast.expr] = []
    value: ast.expr | None = None
    if isinstance(node, ast.Assign):
        targets = list(node.targets)
        value = node.value
    elif isinstance(node, ast.AnnAssign):
        targets = [node.target]
        value = node.value
    if value is None:
        return []
    if not any(isinstance(t, ast.Name) and t.id == "pytest_plugins" for t in targets):
        return []
    if isinstance(value, ast.Constant) and isinstance(value.value, str):
        return [value.value]
    if isinstance(value, (ast.List, ast.Tuple)):
        return [item.value for item in value.elts if isinstance(item, ast.Constant) and isinstance(item.value, str)]
    return []


def extract(source: str, filename: str = "<source>") -> tuple[list[ImportRef], list[ImportRef], list[str], bool]:
    """Return (imports, dynamic references, pytest_plugins, defines_pytest_hooks)."""

    tree = ast.parse(source, filename=filename)
    imports: list[ImportRef] = []
    dynamic: list[ImportRef] = []
    plugins: list[str] = []
    defines_hooks = False

    aliases = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                aliases[alias.asname or alias.name] = alias.name
        elif isinstance(node, ast.ImportFrom) and node.module == "importlib":
            for alias in node.names:
                aliases[alias.asname or alias.name] = "importlib." + alias.name

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append(
                    ImportRef(
                        lineno=node.lineno,
                        kind="import",
                        module=alias.name,
                        name=None,
                        level=0,
                        raw=alias.name,
                    )
                )
        elif isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.names:
                for alias in node.names:
                    imports.append(
                        ImportRef(
                            lineno=node.lineno,
                            kind="from",
                            module=node.module,
                            name=alias.name,
                            level=node.level,
                            raw=f"{base}.{alias.name}",
                        )
                    )
            else:  # pragma: no cover - `from x import ()` is not valid syntax
                imports.append(
                    ImportRef(lineno=node.lineno, kind="from", module=node.module, name=None, level=node.level, raw=base)
                )
        elif isinstance(node, ast.Call):
            ref = _dynamic_ref(node, getattr(node, "lineno", 0), aliases)
            if ref is not None:
                dynamic.append(ref)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            plugins.extend(_pytest_plugins(node))
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name.startswith("pytest_"):
                defines_hooks = True

    return imports, dynamic, sorted(set(plugins)), defines_hooks


def parse_file(path: str, source: str) -> FileInfo:
    """Parse one file, converting a syntax error into data rather than an exception."""

    info = FileInfo(path=path)
    try:
        imports, dynamic, plugins, defines_hooks = extract(source, filename=path)
    except SyntaxError as error:
        info.syntax_error = error.msg or "syntax error"
        info.syntax_error_line = error.lineno or 0
        return info
    except (ValueError, RecursionError) as error:  # pathological source
        info.syntax_error = f"{type(error).__name__}: {error}"
        return info

    info.imports = imports
    info.dynamic_imports = dynamic
    info.pytest_plugins = plugins
    info.defines_pytest_hooks = defines_hooks
    return info
