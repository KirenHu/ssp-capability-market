/**
 * Formats a CNKI bibliographic record under GB/T 7714-2025 default convention
 * with explicit `--gbt-version 2015` fallback support.
 */
export function formatCnkiGbtCitation(record, version = '2025') {
    const authorStr = record.authors.slice(0, 3).join(', ') + (record.authors.length > 3 ? ', 等' : '');
    const doiSuffix = record.doi ? ` DOI:${record.doi}.` : '';
    const citation = `${authorStr}. ${record.title}[J]. ${record.journal}, ${record.year}.${doiSuffix}`;
    return { version, citation };
}
//# sourceMappingURL=v2-gbt2025-cnki.js.map