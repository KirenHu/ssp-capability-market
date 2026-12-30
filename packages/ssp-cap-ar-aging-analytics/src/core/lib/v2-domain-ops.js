export function parseMoneyFixed(raw, currency = 'CNY', scale = 2) {
    const trimmed = raw.trim();
    const isParenNeg = trimmed.startsWith('(') && trimmed.endsWith(')');
    const stripped = (isParenNeg ? trimmed.slice(1, -1) : trimmed)
        .replace(/[,_\s]/g, '')
        .replace(/^[¥$€£]/, '');
    const isMinusNeg = stripped.startsWith('-');
    const unsigned = stripped.replace(/^[+-]/, '');
    if (!/^\d+(\.\d+)?$/.test(unsigned)) {
        throw new Error(`Invalid monetary value: ${raw}`);
    }
    const [intPart, fracPart = ''] = unsigned.split('.');
    const paddedFrac = fracPart.padEnd(scale, '0').slice(0, scale);
    let units = BigInt(intPart ?? '0') * 10n ** BigInt(scale) + BigInt(paddedFrac || '0');
    if (isParenNeg || isMinusNeg) {
        units = -units;
    }
    return { minorUnits: units, scale, currency };
}
export function formatMoneyFixed(amount) {
    const neg = amount.minorUnits < 0n;
    const abs = neg ? -amount.minorUnits : amount.minorUnits;
    const factor = 10n ** BigInt(amount.scale);
    const whole = abs / factor;
    const frac = (abs % factor).toString().padStart(amount.scale, '0');
    return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}
export function selectAgingSnapshot(snapshots, asOfDate, pinnedSnapshotId) {
    if (pinnedSnapshotId) {
        const pinned = snapshots.find((s) => s.snapshotId === pinnedSnapshotId);
        if (!pinned) {
            throw new Error(`Pinned aging snapshot not found: ${pinnedSnapshotId}`);
        }
        return pinned;
    }
    const active = snapshots.find((s) => asOfDate >= s.effectiveFrom && asOfDate <= s.effectiveTo);
    if (!active) {
        throw new Error(`No active aging rule snapshot for date ${asOfDate}`);
    }
    return active;
}
function diffDays(asOfDate, dueDate) {
    const ms = Date.parse(`${asOfDate}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`);
    return Math.floor(ms / 86_400_000);
}
function bucketForDays(overdueDays) {
    if (overdueDays <= 0)
        return 'current';
    if (overdueDays <= 30)
        return '1-30';
    if (overdueDays <= 60)
        return '31-60';
    if (overdueDays <= 90)
        return '61-90';
    return '90+';
}
export function computeArAgingV2(items, snapshots, asOfDate, pinnedSnapshotId) {
    const snapshot = selectAgingSnapshot(snapshots, asOfDate, pinnedSnapshotId);
    const warnings = [];
    if (asOfDate < snapshot.effectiveFrom || asOfDate > snapshot.effectiveTo) {
        warnings.push(`Pinned snapshot ${snapshot.snapshotId} is outside active window ${snapshot.effectiveFrom}..${snapshot.effectiveTo}.`);
    }
    const bucketTotals = new Map([
        ['current', 0n],
        ['1-30', 0n],
        ['31-60', 0n],
        ['61-90', 0n],
        ['90+', 0n],
    ]);
    let total = 0n;
    let provision = 0n;
    const currency = items[0]?.currency ?? 'CNY';
    for (const item of items) {
        const parsed = parseMoneyFixed(item.amountText, item.currency ?? currency);
        const days = diffDays(asOfDate, item.dueDate);
        const bucket = bucketForDays(days);
        bucketTotals.set(bucket, (bucketTotals.get(bucket) ?? 0n) + parsed.minorUnits);
        total += parsed.minorUnits;
        const rateBps = BigInt(snapshot.bucketRatesBps[bucket] ?? 0);
        if (parsed.minorUnits > 0n) {
            provision += (parsed.minorUnits * rateBps + 5000n) / 10000n;
        }
    }
    const bucketsObj = {};
    for (const [key, val] of bucketTotals.entries()) {
        bucketsObj[key] = formatMoneyFixed({ minorUnits: val, scale: 2, currency });
    }
    return {
        schemaVersion: 'DomainResult/v1',
        domain: 'ar-aging',
        pinnedSnapshotId: snapshot.snapshotId,
        asOfDate,
        data: {
            totalMinorUnits: total.toString(),
            totalFormatted: formatMoneyFixed({ minorUnits: total, scale: 2, currency }),
            provisionMinorUnits: provision.toString(),
            provisionFormatted: formatMoneyFixed({ minorUnits: provision, scale: 2, currency }),
            buckets: bucketsObj,
        },
        warnings,
    };
}
