"""Error types with stable codes.

Every failure a caller is expected to handle carries a `code`, so the CLI can map
it to an exit status and the service adapter can map it to a tool error without
matching on English text.
"""

from __future__ import annotations


class TestImpactError(Exception):
    """Base class for expected failures."""

    code = "internal_error"

    def __init__(self, message: str, **detail: object) -> None:
        super().__init__(message)
        self.message = message
        self.detail = detail

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message, "detail": self.detail}


class UsageError(TestImpactError):
    code = "usage_error"


class RepositoryNotFound(TestImpactError):
    code = "repository_not_found"


class GitError(TestImpactError):
    code = "git_error"


class NotAGitRepository(TestImpactError):
    code = "not_a_git_repository"


class ConfigError(TestImpactError):
    code = "config_error"
