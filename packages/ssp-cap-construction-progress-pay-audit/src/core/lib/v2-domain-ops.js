const VALID_CURRENCY_RE = /^[+-]?\d+(?:\.\d{1,2})?$/;

export function parseCents(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
        const err = new Error(`Invalid currency amount: ${String(raw)}`);
        err.code = 'INVALID_AMOUNT';
        throw err;
    }
    const s = String(raw).trim();
    const paren = s.startsWith('(') && s.endsWith(')');
    const clean = (paren ? s.slice(1, -1) : s).replace(/[,_\s¥$]/g, '');
    if (!VALID_CURRENCY_RE.test(clean)) {
        const err = new Error(`Invalid currency format (must be numeric with at most 2 decimals): ${JSON.stringify(raw)}`);
        err.code = 'INVALID_AMOUNT';
        throw err;
    }
    const neg = paren || clean.startsWith('-');
    const [w, f = ''] = clean.replace(/^[+-]/, '').split('.');
    const v = BigInt(w || '0') * 100n + BigInt(f.padEnd(2, '0'));
    return neg ? -v : v;
}

export function formatCents(v) {
    const neg = v < 0n;
    const abs = neg ? -v : v;
    return `${neg ? '-' : ''}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, '0')}`;
}

/** Sign-aware symmetric half-up rounding for basis points (1 bps = 1/10000). */
export function mulBpsHalfUp(amountCents, bps) {
    const b = BigInt(bps);
    if (amountCents >= 0n) {
        return (amountCents * b + 5000n) / 10000n;
    }
    return -((-amountCents * b + 5000n) / 10000n);
}

export function certifyProgressPaymentV2(input, snapshot, asOfDate) {
    const warnings = [];
    if (asOfDate < snapshot.effectiveFrom || asOfDate > snapshot.effectiveTo) {
        warnings.push(`Payment rule snapshot ${snapshot.snapshotId} is outside effective period.`);
    }
    const contractTotal = parseCents(input.contractTotalText);
    const prev = parseCents(input.previousCertifiedText);
    const current = parseCents(input.currentCompletedText);
    const exceedsContractCap = prev + current > contractTotal;
    if (exceedsContractCap) {
        warnings.push('Cumulative certified amount exceeds total contract sum.');
    }
    const retention = mulBpsHalfUp(current, snapshot.retentionBps);
    const recovery = mulBpsHalfUp(current, snapshot.advanceRecoveryBps ?? 0);
    const netPayable = current - retention - recovery;
    return {
        schemaVersion: 'DomainResult/v1',
        domain: 'progress-payment',
        pinnedSnapshotId: snapshot.snapshotId,
        data: {
            periodId: input.periodId,
            grossCurrentCents: Number(current),
            grossCurrentFormatted: formatCents(current),
            retentionHoldbackCents: Number(retention),
            retentionHoldbackFormatted: formatCents(retention),
            advanceRecoveryCents: Number(recovery),
            advanceRecoveryFormatted: formatCents(recovery),
            netPayableCents: Number(netPayable),
            netPayableFormatted: formatCents(netPayable),
            exceedsContractCap,
        },
        warnings,
    };
}
