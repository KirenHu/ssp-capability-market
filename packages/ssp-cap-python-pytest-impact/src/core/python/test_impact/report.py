"""Text rendering for the CLI and for the service tool result.

The text is a view of the canonical analysis value, not a second analysis: it
sorts nothing, filters nothing and hides nothing. When a list is empty it says
why, because "no recommended tests" and "no tests could be analysed" are different
answers that must never look the same.
"""

from __future__ import annotations


def render_analysis(result: dict) -> str:
    lines: list[str] = []
    analysis = result.get("analysis", {})
    change_source = result.get("changeSource") or {}
    recommended = result.get("recommended", [])

    state = "complete" if analysis.get("complete") else "INCOMPLETE"
    lines.append(
        f"{change_source.get('kind', 'unknown')} change set · {len(change_source.get('files', []))} file(s) · "
        f"{analysis.get('scannedFiles', 0)} scanned / {analysis.get('testFiles', 0)} test file(s) · "
        f"{state} · {analysis.get('elapsedMs', 0)} ms"
    )

    if not change_source.get("files"):
        lines.append("")
        lines.append("No changed files were found for the requested source.")
        lines.append("An empty comparison is not evidence that the change is safe.")

    lines.append("")
    if recommended:
        lines.append("Recommended tests:")
        for item in recommended:
            note = f"  ({item['note']})" if item.get("note") else ""
            lines.append(f"  {item['test']}  [{item['evidence']}]{note}")
        lines.append("")
        lines.append("Why they are related:")
        for item in recommended:
            lines.append(f"  {' -> '.join(item.get('path', []))}")
    else:
        lines.append("Recommended tests: none found.")
        lines.append("  No static import path reached a test. That does not mean the change is safe.")

    widening = result.get("widening", [])
    if widening:
        lines.append("")
        lines.append("Widen before skipping anything:")
        for item in widening:
            lines.append(f"  {item['target']}  [{item.get('evidence', '')}/{item.get('reason', '')}]")
            lines.append(f"    {item.get('detail', '')}")

    unassociated = result.get("unassociated", [])
    if unassociated:
        lines.append("")
        lines.append("Changed files with no static test association:")
        for item in unassociated:
            hints = item.get("namingHints") or []
            suffix = f"  hints: {', '.join(hints)}" if hints else ""
            lines.append(f"  {item['path']}  ({item['reason']}){suffix}")
        lines.append("  No static association is not the same as no test covering it.")

    unresolved = result.get("unresolved", [])
    if unresolved:
        lines.append("")
        lines.append("Imports this analysis could not follow:")
        for item in unresolved[:15]:
            lines.append(f"  {item['file']}:{item['line']}  {item['kind']}  {item['detail']}")
        if len(unresolved) > 15:
            lines.append(f"  … and {len(unresolved) - 15} more")

    problems = result.get("problems", [])
    if problems:
        lines.append("")
        lines.append("Problems:")
        for problem in problems[:12]:
            location = f"{problem.get('path', '')}:{problem.get('line', 0)}" if problem.get("path") else ""
            lines.append(f"  [{problem.get('code', '')}] {location} {problem.get('message', '')}")

    return "\n".join(lines)


def render_graph(result: dict) -> str:
    lines = [f"{result['module']} · {result['direction']} · depth {result['depth']}"]
    edges = result.get("edges", [])
    if not edges:
        lines.append("  (no edges)")
    for edge in edges:
        lines.append(f"  {edge['module']}  {edge.get('path', '')}:{edge.get('line', 0)}")
    unresolved = result.get("unresolved", [])
    if unresolved:
        lines.append("  unresolved:")
        for item in unresolved:
            lines.append(f"    {item['file']}:{item['line']}  {item['kind']}  {item['detail']}")
    if not result.get("complete", True):
        lines.append("  (analysis incomplete: see the analyze output for limits)")
    return "\n".join(lines)


def render_doctor(report: dict) -> str:
    lines = [f"repository: {report['repository']}"]
    config = report.get("config", {})
    lines.append(f"pytest config: {config.get('pytestSource') or '(defaults)'}")
    lines.append(f"source roots: {', '.join(config.get('sourceRoots') or [])}")
    lines.append(f"test roots: {', '.join(config.get('testRoots') or [])}")
    lines.append(f"python_files: {', '.join(config.get('pythonFiles') or [])}")
    lines.append(
        f"scanned: {report.get('scannedFiles', 0)} files, {report.get('testFiles', 0)} test files, "
        f"{report.get('modules', 0)} modules"
    )
    problems = report.get("problems", [])
    if problems:
        lines.append("")
        lines.append("problems:")
        for problem in problems:
            lines.append(f"  [{problem.get('code')}] {problem.get('path', '')} {problem.get('message', '')}")
    unresolved = report.get("unresolved", [])
    if unresolved:
        lines.append("")
        lines.append("unresolved imports:")
        for item in unresolved[:20]:
            lines.append(f"  {item['file']}:{item['line']}  {item['kind']}  {item['detail']}")
    return "\n".join(lines)
