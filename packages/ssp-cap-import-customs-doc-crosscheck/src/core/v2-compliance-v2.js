export const VOLATILITY_FRESHNESS_DAYS = { high: 90, medium: 180, low: 365 };
function daysBetween(laterIso, earlierIso) {
    return Math.floor((Date.parse(`${laterIso}T00:00:00Z`) - Date.parse(`${earlierIso}T00:00:00Z`)) / 86_400_000);
}
export const DEFAULT_IMPORT_CUSTOMS_RULES = [
    {
        meta: {
            ruleId: 'IMP-CCC-PERMIT-01',
            sourceCitation: 'GACC Import Regulatory Conditions (CCC / Quarantine Certificate Gate)',
            effectiveFrom: '2025-01-01',
            effectiveTo: '2027-12-31',
            lastVerifiedAt: '2026-04-20',
            volatility: 'high',
        },
        evaluate: (doc, meta) => {
            if (doc.fields['requiresCcc'] === true && doc.fields['hasCccCert'] !== true) {
                return {
                    ruleId: meta.ruleId,
                    severity: 'blocker',
                    message: 'Imported goods require mandatory CCC certificate or exemption prior to customs entry.',
                    source: 'deterministic_rule',
                    sourceCitation: meta.sourceCitation,
                };
            }
            return null;
        },
    },
];
export function runImportCustomsCheckV2(doc, rules = DEFAULT_IMPORT_CUSTOMS_RULES, options = { asOfDate: '2026-06-01', offlineOnly: true }) {
    const offlineOnly = options.offlineOnly ?? true;
    if (offlineOnly && options.remoteLlmAllowed) {
        throw new Error('Trade confidentiality guard: remoteLlmAllowed is forbidden when offlineOnly is enforced.');
    }
    const deterministicFindings = [];
    const freshnessWarnings = [];
    for (const rule of rules) {
        const { meta } = rule;
        const maxDays = VOLATILITY_FRESHNESS_DAYS[meta.volatility];
        if (options.asOfDate < meta.effectiveFrom || options.asOfDate > meta.effectiveTo) {
            freshnessWarnings.push(`Rule ${meta.ruleId} is outside effective dates.`);
        }
        else if (daysBetween(options.asOfDate, meta.lastVerifiedAt) > maxDays) {
            freshnessWarnings.push(`Rule ${meta.ruleId} exceeded ${maxDays}d high-volatility freshness budget.`);
        }
        const finding = rule.evaluate?.(doc, meta);
        if (finding)
            deterministicFindings.push({ ...finding, source: 'deterministic_rule' });
    }
    return {
        schemaVersion: 'ComplianceResult/v2',
        domain: 'import-customs-check',
        offlineOnlyEnforced: offlineOnly,
        disclaimer: 'Import clearance pre-check only; final release depends on customs authority inspection.',
        deterministicFindings,
        semanticFindings: (options.semanticSuggestions ?? []).map((s) => ({ ...s, source: 'semantic_llm' })),
        freshnessWarnings,
        passedDeterministicGate: !deterministicFindings.some((f) => f.severity === 'blocker'),
    };
}
