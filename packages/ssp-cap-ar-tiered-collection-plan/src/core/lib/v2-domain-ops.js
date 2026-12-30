export function parseCents(raw) {
    const s = raw.trim();
    const paren = s.startsWith('(') && s.endsWith(')');
    const clean = (paren ? s.slice(1, -1) : s).replace(/[,_\s¥$]/g, '');
    const neg = paren || clean.startsWith('-');
    const body = clean.replace(/^[+-]/, '');
    if (!/^\d+(\.\d+)?$/.test(body))
        throw new Error(`Invalid amount: ${raw}`);
    const [w, f = ''] = body.split('.');
    const units = BigInt(w ?? '0') * 100n + BigInt(f.padEnd(2, '0').slice(0, 2));
    return neg ? -units : units;
}
export function formatCents(units) {
    const neg = units < 0n;
    const abs = neg ? -units : units;
    return `${neg ? '-' : ''}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, '0')}`;
}
export function planArCollectionV2(accounts, snapshots, asOfDate, pinnedSnapshotId) {
    const snapshot = pinnedSnapshotId
        ? snapshots.find((s) => s.snapshotId === pinnedSnapshotId)
        : snapshots.find((s) => asOfDate >= s.effectiveFrom && asOfDate <= s.effectiveTo);
    if (!snapshot)
        throw new Error('No matching collection rule snapshot');
    const warnings = [];
    if (asOfDate < snapshot.effectiveFrom || asOfDate > snapshot.effectiveTo) {
        warnings.push(`Snapshot ${snapshot.snapshotId} is outside effective period.`);
    }
    const [t1 = 15, t2 = 45, t3 = 90] = snapshot.escalationDays;
    const items = accounts.map((acc) => {
        const principal = parseCents(acc.principalText);
        if (acc.disputed) {
            return {
                accountId: acc.accountId,
                principalFormatted: formatCents(principal),
                lateFeeFormatted: '0.00',
                totalDueFormatted: formatCents(principal),
                stage: 'hold-dispute',
            };
        }
        const billableDays = Math.max(0, acc.overdueDays - snapshot.graceDays);
        const lateFee = principal > 0n && billableDays > 0
            ? (principal * BigInt(snapshot.dailyLateFeeBps) * BigInt(billableDays) + 5000n) / 10000n
            : 0n;
        const stage = acc.overdueDays <= snapshot.graceDays
            ? 'grace'
            : acc.overdueDays < t1
                ? 'reminder'
                : acc.overdueDays < t2
                    ? 'formal-demand'
                    : acc.overdueDays >= t3
                        ? 'legal-review'
                        : 'formal-demand';
        return {
            accountId: acc.accountId,
            principalFormatted: formatCents(principal),
            lateFeeFormatted: formatCents(lateFee),
            totalDueFormatted: formatCents(principal + lateFee),
            stage,
        };
    });
    return {
        schemaVersion: 'DomainResult/v1',
        domain: 'ar-collection',
        pinnedSnapshotId: snapshot.snapshotId,
        disclaimer: 'Operational collection schedule only; verify statutory late-fee caps with legal counsel before issuing demand letters.',
        data: items,
        warnings,
    };
}
