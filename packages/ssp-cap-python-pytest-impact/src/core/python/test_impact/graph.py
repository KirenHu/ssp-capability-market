"""The module dependency graph.

Edges point from importer to imported. Selection walks the reverse direction:
start at a changed module, follow importers, stop at test files. Cycles are normal
in Python (two modules importing each other inside function bodies), so every
traversal keeps a visited set and no path is ever longer than the graph.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field


@dataclass
class Edge:
    source: str  # importer module
    target: str  # imported module
    file: str  # repo-relative file of the importer
    line: int


@dataclass
class Graph:
    edges: list[Edge] = field(default_factory=list)
    _forward: dict[str, dict[str, Edge]] = field(default_factory=dict, repr=False)

    def add(self, edge: Edge) -> None:
        self.edges.append(edge)
        self._forward.setdefault(edge.source, {})[edge.target] = edge

    def imports_of(self, module: str, depth: int = 1) -> list[tuple[str, list[str]]]:
        """Forward closure: (module, path from `module` to it)."""

        return self._closure(module, depth, self._forward)

    def importers_of(self, module: str, depth: int = 1) -> list[tuple[str, list[str]]]:
        """Reverse closure: (module that depends on `module`, path from `module` to it)."""

        reverse: dict[str, dict[str, Edge]] = {}
        for edge in self.edges:
            reverse.setdefault(edge.target, {})[edge.source] = edge
        return self._closure(module, depth, reverse)

    @staticmethod
    def _closure(
        start: str, depth: int, adjacency: dict[str, dict[str, Edge]]
    ) -> list[tuple[str, list[str]]]:
        if depth <= 0:
            return []
        seen = {start}
        queue: deque[tuple[str, list[str]]] = deque([(start, [start])])
        result: list[tuple[str, list[str]]] = []
        while queue:
            node, path = queue.popleft()
            if len(path) - 1 >= depth:
                continue
            for neighbour in sorted(adjacency.get(node, {})):
                if neighbour in seen:
                    continue
                seen.add(neighbour)
                next_path = path + [neighbour]
                result.append((neighbour, next_path))
                queue.append((neighbour, next_path))
        return result

    def reverse_neighbours(self, module: str) -> list[str]:
        """Modules that import `module` directly."""

        return sorted({edge.source for edge in self.edges if edge.target == module})

    def has_cycle(self) -> bool:
        """Iterative DFS; recursion depth is not bounded by the graph size."""

        state: dict[str, int] = {}
        for start in {edge.source for edge in self.edges}:
            if state.get(start):
                continue
            stack = [(start, iter(sorted(self._forward.get(start, {}))))]
            state[start] = 1
            while stack:
                node, children = stack[-1]
                advanced = False
                for child in children:
                    if state.get(child) == 1:
                        return True
                    if not state.get(child):
                        state[child] = 1
                        stack.append((child, iter(sorted(self._forward.get(child, {})))))
                        advanced = True
                        break
                if not advanced:
                    state[node] = 2
                    stack.pop()
        return False
