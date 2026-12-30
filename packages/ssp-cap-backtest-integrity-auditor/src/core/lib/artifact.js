/**
 * The backtest-artifact contract: the normalized shape `verdict` audits,
 * regardless of which engine produced it. Dependency-free on purpose, like
 * the market-data seam — an engine implements this and nothing else.
 * @module backtest-integrity-auditor
 */
/** Bar duration per timeframe, milliseconds. 1w = 7 calendar days. */
export const TIMEFRAME_MS = {
    '1m': 60_000,
    '5m': 300_000,
    '15m': 900_000,
    '30m': 1_800_000,
    '1h': 3_600_000,
    '4h': 14_400_000,
    '1d': 86_400_000,
    '1w': 604_800_000,
};
/**
 * Signed per-trade return on the ENTRY notional, fraction (0.01 = +1%),
 * before any extra costs. Shorts use (entry - exit) / entry, the standard
 * return-on-initial-capital convention.
 */
export function tradeReturn(trade) {
    return trade.side === 'long'
        ? trade.exitPrice / trade.entryPrice - 1
        : 1 - trade.exitPrice / trade.entryPrice;
}
function isFiniteNumber(x) {
    return typeof x === 'number' && Number.isFinite(x);
}
function isIsoParseable(x) {
    return typeof x === 'string' && Number.isFinite(Date.parse(x));
}
/**
 * Validate an unknown value into a {@link BacktestArtifact}. Throws with a
 * message naming the first offending field — loud beats lenient in an
 * evidence pipeline.
 */
export function parseArtifact(value) {
    if (typeof value !== 'object' || value === null) {
        throw new Error('artifact must be a JSON object');
    }
    const a = value;
    if (a.version !== 1)
        throw new Error(`artifact.version must be 1 (got ${JSON.stringify(a.version)})`);
    if (typeof a.symbol !== 'string' || a.symbol.length === 0)
        throw new Error('artifact.symbol must be a non-empty string');
    if (typeof a.timeframe !== 'string' || !(a.timeframe in TIMEFRAME_MS)) {
        throw new Error(`artifact.timeframe must be one of ${Object.keys(TIMEFRAME_MS).join(', ')} (got ${JSON.stringify(a.timeframe)})`);
    }
    if (!Array.isArray(a.trades))
        throw new Error('artifact.trades must be an array');
    if (a.trades.length === 0)
        throw new Error('artifact.trades is empty — nothing to audit');
    a.trades.forEach((t, i) => {
        if (typeof t !== 'object' || t === null)
            throw new Error(`trades[${i}] must be an object`);
        const trade = t;
        if (!isIsoParseable(trade.entryTime))
            throw new Error(`trades[${i}].entryTime is not a parseable ISO-8601 time`);
        if (!isIsoParseable(trade.exitTime))
            throw new Error(`trades[${i}].exitTime is not a parseable ISO-8601 time`);
        if (Date.parse(trade.exitTime) < Date.parse(trade.entryTime)) {
            throw new Error(`trades[${i}] exits before it enters`);
        }
        if (trade.side !== 'long' && trade.side !== 'short')
            throw new Error(`trades[${i}].side must be 'long' or 'short'`);
        if (!isFiniteNumber(trade.entryPrice) || trade.entryPrice <= 0)
            throw new Error(`trades[${i}].entryPrice must be a positive finite number`);
        if (!isFiniteNumber(trade.exitPrice) || trade.exitPrice <= 0)
            throw new Error(`trades[${i}].exitPrice must be a positive finite number`);
    });
    if (a.costs !== undefined && a.costs !== null) {
        const c = a.costs;
        if (typeof c !== 'object' || typeof c.included !== 'boolean')
            throw new Error('artifact.costs.included must be a boolean');
    }
    return value;
}
