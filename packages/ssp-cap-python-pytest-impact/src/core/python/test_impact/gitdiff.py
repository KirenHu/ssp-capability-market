"""Git change collection.

Only read-only git commands are used: ``rev-parse``, ``diff``, ``status`` and
``show``. Nothing here checks out, resets, stashes or fetches, so running the
analysis never moves the working tree the user is looking at.

Comparison semantics are stated explicitly rather than inferred:

``working``
    ``git diff HEAD`` (staged and unstaged together) plus untracked files. This is
    "everything that differs from the last commit".
``base``
    ``git diff <base>`` plus untracked files; the base must resolve to a commit.
``explicit``
    The caller's list, with the status inferred from the filesystem.
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass, field
from pathlib import Path


class GitFailure(Exception):
    def __init__(self, message: str, detail: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.detail = detail


@dataclass
class Change:
    status: str  # A(dded) M(odified) D(eleted) R(enamed) C(opied)
    path: str
    old_path: str | None = None

    def to_dict(self) -> dict:
        data = {"path": self.path, "status": self.status}
        if self.old_path:
            data["oldPath"] = self.old_path
        return data


@dataclass
class ChangeSet:
    kind: str
    repository: str
    base: str | None = None
    changes: list[Change] = field(default_factory=list)
    problems: list[dict] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "kind": self.kind,
            "repository": self.repository,
            "base": self.base,
            "files": [change.to_dict() for change in self.changes],
            "problems": list(self.problems),
        }


def _git(repo: Path, args: list[str], timeout: float = 30.0) -> subprocess.CompletedProcess:
    # Argument array, no shell: nothing here can be re-interpreted by a shell.
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
        shell=False,
    )


def ensure_repository(repo: Path) -> str:
    """Return the repository top level, or raise a readable failure."""

    result = _git(repo, ["rev-parse", "--show-toplevel"])
    if result.returncode != 0:
        raise GitFailure("not a git repository", (result.stderr or result.stdout or "").strip()[:400])
    return result.stdout.strip().replace("\\", "/")


def verify_base(repo: Path, base: str) -> str:
    result = _git(repo, ["rev-parse", "--verify", "--end-of-options", f"{base}^{{commit}}"])
    if result.returncode != 0:
        raise GitFailure(f"base revision not found: {base}", (result.stderr or "").strip()[:400])
    return result.stdout.strip()


def _parse_name_status(output: str) -> list[Change]:
    changes: list[Change] = []
    fields = iter(output.split("\0"))
    for status in fields:
        if not status:
            continue
        if "\t" in status:
            parts = status.split("\t")
            code = parts[0][0].upper()
            changes.append(Change(code, parts[-1], parts[1] if code in {"R", "C"} else None))
            continue
        code = status[0].upper()
        first = next(fields, "")
        second = next(fields, "") if code in {"R", "C"} else None
        changes.append(Change(code, second if second is not None else first, first if second is not None else None))
    return changes


def _untracked(repo: Path) -> list[Change]:
    result = _git(repo, ["status", "--porcelain", "-z", "--untracked-files=all"])
    if result.returncode != 0:
        return []
    changes: list[Change] = []
    for entry in result.stdout.split("\0"):
        if entry.startswith("?? "):
            changes.append(Change(status="A", path=entry[3:].strip()))
    return changes


def _dedupe(changes: list[Change]) -> list[Change]:
    by_path: dict[str, Change] = {}
    for change in changes:
        previous = by_path.get(change.path)
        if previous is None or (previous.status == "M" and change.status in {"A", "D"}):
            by_path[change.path] = change
    return [by_path[key] for key in sorted(by_path)]


def collect(repo: Path, base: str | None = None, explicit: list[str] | None = None) -> ChangeSet:
    repo = repo.resolve()

    if explicit is not None:
        # An explicit list is the caller's statement about the change, so it does
        # not need git at all: this is also how the tool is used on an exported
        # tree that has no .git directory.
        changes: list[Change] = []
        for item in explicit:
            raw = item.replace("\\", "/").strip()
            if not raw:
                continue
            absolute = (repo / raw).resolve()
            try:
                relative = absolute.relative_to(repo).as_posix()
            except ValueError:
                raise GitFailure(f"changed path is outside repository: {raw}")
            status = "M" if (repo / relative).exists() else "D"
            changes.append(Change(status=status, path=relative))
        return ChangeSet(kind="explicit", repository=str(repo), changes=_dedupe(changes))

    top = ensure_repository(repo)
    if Path(top).resolve() != repo:
        raise GitFailure("repo must be the Git repository root")

    if base:
        base = verify_base(repo, base)
        diff = _git(repo, ["diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "-M", base, "--", "."])
        if diff.returncode != 0:
            raise GitFailure("git diff failed", (diff.stderr or "").strip()[:400])
        changes = _parse_name_status(diff.stdout) + _untracked(repo)
        return ChangeSet(kind="base", repository=top, base=base, changes=_dedupe(changes))

    diff = _git(repo, ["diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "-M", "HEAD", "--", "."])
    if diff.returncode != 0:
        raise GitFailure("git diff failed", (diff.stderr or "").strip()[:400])
    changes = _parse_name_status(diff.stdout) + _untracked(repo)
    return ChangeSet(kind="working", repository=top, changes=_dedupe(changes))


def read_at(repo: Path, ref: str, path: str) -> str | None:
    """Read a file as it existed at `ref`; used for deleted and renamed sources."""

    result = _git(repo, ["show", f"{ref}:{path}"])
    if result.returncode != 0:
        return None
    return result.stdout
