"""Optional on-disk cache for parsed file information.

Off by default. Writing a cache into a repository the plugin does not own is a
side effect nobody asked for, so a cache directory has to be named explicitly
(``--cache-dir``).

Correctness rules:

* the key is a SHA256 hash of the file content, so an edit invalidates it;
* the configuration hash is part of the key, so changing roots or python_files
  cannot resurrect a stale answer;
* a corrupt or unreadable cache file is ignored and rebuilt, never fatal;
* results are identical with and without the cache (proved by a test).
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path


class Cache:
    def __init__(self, directory: Path, namespace: str) -> None:
        self.directory = directory
        self.path = directory / f"{namespace}.json"
        self._entries: dict[str, dict] = {}
        self._dirty = False

    def load(self) -> None:
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self._entries = {}
            return
        entries = payload.get("entries") if isinstance(payload, dict) else None
        self._entries = entries if isinstance(entries, dict) else {}

    @staticmethod
    def signature(path: Path) -> str | None:
        try:
            stat = path.stat()
        except OSError:
            return None
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def get(self, path: Path, relative: str, config_hash: str) -> dict | None:
        signature = self.signature(path)
        if signature is None:
            return None
        entry = self._entries.get(relative)
        if not isinstance(entry, dict):
            return None
        if entry.get("signature") != signature or entry.get("config") != config_hash:
            return None
        payload = entry.get("data")
        return payload if isinstance(payload, dict) else None

    def put(self, relative: str, signature: str, config_hash: str, data: dict) -> None:
        self._entries[relative] = {"signature": signature, "config": config_hash, "data": data}
        self._dirty = True

    def save(self) -> None:
        if not self._dirty:
            return
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
            payload = {"version": 1, "entries": self._entries}
            temporary = self.path.with_suffix(".tmp")
            temporary.write_text(json.dumps(payload), encoding="utf-8")
            os.replace(temporary, self.path)
        except OSError:
            # A cache that cannot be written is not an analysis failure.
            pass

    @staticmethod
    def hash_config(config_dict: dict) -> str:
        relevant = {
            "sourceRoots": config_dict.get("sourceRoots"),
            "testRoots": config_dict.get("testRoots"),
            "pythonFiles": config_dict.get("pythonFiles"),
            "excludes": config_dict.get("excludes"),
            "testpaths": config_dict.get("testpaths"),
        }
        return hashlib.sha256(json.dumps(relevant, sort_keys=True).encode("utf-8")).hexdigest()[:16]

    @classmethod
    def for_repository(cls, directory: Path, repository: Path) -> "Cache":
        namespace = hashlib.sha256(str(repository).encode("utf-8")).hexdigest()[:16]
        return cls(directory, namespace)

    def clear(self) -> None:
        try:
            self.path.unlink()
        except OSError:
            pass
        self._entries = {}
        self._dirty = False
