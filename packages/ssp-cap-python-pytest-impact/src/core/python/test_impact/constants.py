"""Shared vocabulary.

Evidence kinds are part of the output contract: a caller may filter on them, so
they live in one place and never drift between the analyser, the renderer and the
adapter.
"""

from __future__ import annotations

DIRECT_IMPORT = "direct_import"
TRANSITIVE_IMPORT = "transitive_import"
PYTEST_SCOPE = "pytest_scope"
CONFIGURATION_CHANGE = "configuration_change"
NAMING_HINT = "naming_hint"
UNRESOLVED_DEPENDENCY = "unresolved_dependency"
CHANGED_TEST = "changed_test"

EVIDENCE_KINDS = (
    CHANGED_TEST,
    DIRECT_IMPORT,
    TRANSITIVE_IMPORT,
    PYTEST_SCOPE,
    CONFIGURATION_CHANGE,
    NAMING_HINT,
    UNRESOLVED_DEPENDENCY,
)

EVIDENCE_RANK = {
    CHANGED_TEST: 0,
    DIRECT_IMPORT: 1,
    PYTEST_SCOPE: 2,
    TRANSITIVE_IMPORT: 3,
    CONFIGURATION_CHANGE: 4,
}

PYTEST_CONFIG_FILES = {"pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"}
