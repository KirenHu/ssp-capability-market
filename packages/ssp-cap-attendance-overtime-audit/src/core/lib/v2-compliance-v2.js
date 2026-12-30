export const VOLATILITY_FRESHNESS_DAYS = {
    high: 90,
    medium: 180,
    low: 365,
};
function daysBetween(laterIso, earlierIso) {
    return Math.floor((Date.parse(`${laterIso}T00:00:00Z`) - Date.parse(`${earlierIso}T00:00:00Z`)) / 86_400_000);
}
export const DEFAULT_ATTENDANCE_RULES = [
    {
        meta: {
            ruleId: 'ATT-OT-CAP-01',
            sourceCitation: 'PRC Labor Law Art. 41 (Monthly Overtime 36h Cap)',
            effectiveFrom: '1995-01-01',
            effectiveTo: '2027-12-31',
            lastVerifiedAt: '2026-04-01',
            volatility: 'medium',
        },
        evaluate: (doc, meta) => {
            const ot = Number(doc.fields['monthlyOvertimeHours'] ?? 0);
            if (ot > 36) {
                return {
                    ruleId: meta.ruleId,
                    severity: 'blocker',
                    message: `Monthly overtime ${ot}h exceeds statutory 36h cap.`,
                    source: 'deterministic_rule',
                    sourceCitation: meta.sourceCitation,
                };
            }
            return null;
        },
    },
];
export function runAttendanceComplianceV2(doc, rules = DEFAULT_ATTENDANCE_RULES, options = { asOfDate: '2026-06-01', offlineOnly: true }) {
    const offlineOnly = options.offlineOnly ?? true;
    if (offlineOnly && options.remoteLlmAllowed) {
        throw new Error('HR PII guard: remoteLlmAllowed is forbidden when offlineOnly is enforced.');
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
            freshnessWarnings.push(`Rule ${meta.ruleId} exceeded ${maxDays}d freshness budget.`);
        }
        if (rule.evaluate) {
            const finding = rule.evaluate(doc, meta);
            if (finding)
                deterministicFindings.push({ ...finding, source: 'deterministic_rule' });
        }
    }
    return {
        schemaVersion: 'ComplianceResult/v2',
        domain: 'attendance-check',
        offlineOnlyEnforced: offlineOnly,
        disclaimer: 'HR attendance pre-check only; not formal legal or labor arbitration advice.',
        deterministicFindings,
        semanticFindings: (options.semanticSuggestions ?? []).map((s) => ({ ...s, source: 'semantic_llm' })),
        freshnessWarnings,
        passedDeterministicGate: !deterministicFindings.some((f) => f.severity === 'blocker'),
    };
}
