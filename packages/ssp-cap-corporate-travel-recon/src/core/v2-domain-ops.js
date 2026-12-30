import { TravelError } from './travel.js';

/**
 * Strict BigInt cent parser with half-up rounding for >2 decimal places.
 * Upstream fix:
 * 1. Rejects non-numeric strings with typed TravelError (never uncaught BigInt SyntaxError).
 * 2. Rounds >2 decimal places half-up (e.g. "10.009" -> 1001n = "10.01", "10.005" -> 1001n, "10.004" -> 1000n)
 *    instead of silently truncating.
 * 3. Handles accounting parentheses "(100.50)" without double-negating "(-100)".
 */
export function parseCents(raw) {
    if (raw === null || raw === undefined) {
        throw new TravelError('E_TRAVEL_AMOUNT_INVALID', `无效金额：${JSON.stringify(raw)}`, '请提供合法十进制金额字符串');
    }
    const s = String(raw).trim();
    if (!s) {
        throw new TravelError('E_TRAVEL_AMOUNT_INVALID', '金额为空', '请提供合法十进制金额字符串');
    }
    const paren = s.startsWith('(') && s.endsWith(')');
    const inner = (paren ? s.slice(1, -1) : s).trim().replace(/\u2212/g, '-');
    const clean = inner.replace(/[,_\s¥￥$€]/g, '');
    const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(clean);
    if (!m) {
        throw new TravelError('E_TRAVEL_AMOUNT_INVALID', `金额“${raw}”格式不合法`, '请改为如 1234.56 或 (100.00) 的标准数字');
    }
    const neg = paren || m[1] === '-';
    const whole = BigInt(m[2]) * 100n;
    const frac = m[3] ?? '';
    const padded = frac.padEnd(3, '0');
    const baseTwo = BigInt(padded.slice(0, 2));
    const roundUp = Number(padded[2]) >= 5 ? 1n : 0n;
    const v = whole + baseTwo + roundUp;
    return neg && v > 0n ? -v : v;
}

export function formatCents(v) {
    const neg = v < 0n;
    const abs = neg ? -v : v;
    return `${neg ? '-' : ''}${(abs / 100n).toString()}.${(abs % 100n).toString().padStart(2, '0')}`;
}

function toBigIntCents(value, fieldName) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
    throw new TravelError('E_TRAVEL_POLICY_INVALID', `政策上限 ${fieldName} 必须为整数分`);
}

export function reconcileTravelClaimsV2(claims, snapshot, asOfDate) {
    if (!Array.isArray(claims)) {
        throw new TravelError('E_TRAVEL_POLICY_INVALID', 'claims 必须为数组');
    }
    if (!snapshot || typeof snapshot !== 'object') {
        throw new TravelError('E_TRAVEL_POLICY_INVALID', 'snapshot 政策快照不能为空');
    }
    const hotelCap = toBigIntCents(snapshot.hotelNightCapCents ?? 0, 'hotelNightCapCents');
    const mealCap = toBigIntCents(snapshot.mealDailyCapCents ?? 0, 'mealDailyCapCents');

    const warnings = [];
    if (typeof asOfDate === 'string' && (asOfDate < snapshot.effectiveFrom || asOfDate > snapshot.effectiveTo)) {
        warnings.push(`Travel policy snapshot ${snapshot.snapshotId} is outside effective period.`);
    }
    const lines = claims.map((c) => {
        const claimed = parseCents(c.amountText);
        const units = Number(c.units ?? 1);
        if (!Number.isInteger(units) || units < 0) {
            throw new TravelError('E_TRAVEL_POLICY_INVALID', `报销天数/晚数 units=${JSON.stringify(c.units)} 必须为非负整数`);
        }
        const cap =
            c.category === 'hotel'
                ? hotelCap * BigInt(units)
                : c.category === 'meal'
                    ? mealCap * BigInt(units)
                    : claimed;
        const over = claimed > cap ? claimed - cap : 0n;
        const allowed = claimed > cap ? cap : claimed;
        return {
            claimId: c.claimId,
            claimedFormatted: formatCents(claimed),
            allowedFormatted: formatCents(allowed),
            overPolicyFormatted: formatCents(over),
            compliant: over === 0n,
        };
    });
    return {
        schemaVersion: 'DomainResult/v1',
        domain: 'travel-recon',
        pinnedSnapshotId: snapshot.snapshotId,
        data: lines,
        warnings,
    };
}
