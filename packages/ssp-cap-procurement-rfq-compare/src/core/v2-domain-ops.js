import { RfqError } from './errors.js';
import { isIsoDate } from './rfq.js';

/**
 * Parse a decimal money string into exact BigInt cents with half-up rounding.
 * Upstream fix: no longer silently truncates >2 decimal places (e.g. "10.999" -> 1100n = "11.00",
 * "10.005" -> 1001n = "10.01", "10.004" -> 1000n = "10.00") and raises typed RfqError on invalid input.
 */
export function parseCents(raw) {
    if (raw === null || raw === undefined) {
        throw new RfqError('E_RFQ_PRICE', `Invalid price: ${JSON.stringify(raw)}`);
    }
    const clean = String(raw).trim().replace(/[,_\s¥￥$€]/g, '');
    const m = /^(\d+)(?:\.(\d+))?$/.exec(clean);
    if (!m) {
        throw new RfqError('E_RFQ_PRICE', `Invalid price: ${JSON.stringify(raw)}`);
    }
    const whole = BigInt(m[1]) * 100n;
    const frac = m[2] ?? '';
    const padded = frac.padEnd(3, '0');
    const baseTwo = BigInt(padded.slice(0, 2));
    const roundUp = Number(padded[2]) >= 5 ? 1n : 0n;
    return whole + baseTwo + roundUp;
}

export function formatCents(v) {
    const neg = v < 0n;
    const abs = neg ? -v : v;
    return `${neg ? '-' : ''}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, '0')}`;
}

export function compareRfqQuotesV2(quotes, snapshot, asOfDate) {
    if (!Array.isArray(quotes) || quotes.length === 0) {
        throw new RfqError('E_RFQ_EMPTY', 'quotes must be a non-empty array');
    }
    if (!snapshot || typeof snapshot !== 'object') {
        throw new RfqError('E_RFQ_ROW', 'snapshot is required');
    }
    if (typeof asOfDate !== 'string' || !isIsoDate(asOfDate)) {
        throw new RfqError('E_RFQ_DATE', `as_of_date=${JSON.stringify(asOfDate)}`);
    }
    const warnings = [];
    if (asOfDate < snapshot.effectiveFrom || asOfDate > snapshot.effectiveTo) {
        warnings.push(`RFQ scoring snapshot ${snapshot.snapshotId} is outside effective period.`);
    }
    const totals = quotes.map((q) => {
        const qty = Number(q.quantity);
        if (!Number.isInteger(qty) || qty <= 0) {
            throw new RfqError('E_RFQ_QTY', `quantity=${JSON.stringify(q.quantity)}`);
        }
        const leadDays = Number(q.leadTimeDays);
        if (!Number.isInteger(leadDays) || leadDays < 0) {
            throw new RfqError('E_RFQ_LEAD_TIME', `leadTimeDays=${JSON.stringify(q.leadTimeDays)}`);
        }
        const unitCents = parseCents(q.unitPriceText);
        if (unitCents <= 0n) {
            throw new RfqError('E_RFQ_PRICE', `unitPriceText=${JSON.stringify(q.unitPriceText)}`);
        }
        const freightCents = parseCents(q.freightText ?? '0');
        return {
            q: { ...q, quantity: qty, leadTimeDays: leadDays },
            unitCents,
            freightCents,
            landed: unitCents * BigInt(qty) + freightCents,
        };
    });
    const minLanded = totals.reduce((min, x) => (x.landed < min ? x.landed : min), totals[0].landed);
    const positiveLeads = totals.map((x) => x.q.leadTimeDays).filter((d) => d > 0);
    const minLead = positiveLeads.length > 0 ? Math.min(...positiveLeads) : 0;
    const priceWeightBps = BigInt(snapshot.priceWeightBps ?? 0);
    const leadWeightBps = Number(snapshot.leadTimeWeightBps ?? 0);

    const ranked = totals
        .map(({ q, unitCents, landed }) => {
            const priceScore = landed > 0n ? Number((minLanded * priceWeightBps) / landed) : 0;
            const leadScore =
                q.leadTimeDays === 0
                    ? leadWeightBps
                    : minLead > 0
                        ? Math.floor((minLead * leadWeightBps) / q.leadTimeDays)
                        : 0;
            return {
                vendorId: q.vendorId,
                unitPriceFormatted: formatCents(unitCents),
                landedTotalFormatted: formatCents(landed),
                compositeScoreBps: priceScore + leadScore,
            };
        })
        .sort((a, b) => b.compositeScoreBps - a.compositeScoreBps || a.vendorId.localeCompare(b.vendorId));

    return {
        schemaVersion: 'DomainResult/v1',
        domain: 'rfq-compare',
        pinnedSnapshotId: snapshot.snapshotId,
        data: ranked,
        warnings,
    };
}
