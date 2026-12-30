/**
 * Effective sample size: duplicated or overlapping same-side trades are not
 * independent observations. One lucky trade copied 800 times must not buy
 * its way past the power check or narrow the baseline distribution.
 * @module backtest-integrity-auditor
 */
import { barIndexAt } from './fill-validation.js';
/**
 * Greedy non-overlap selection per side: sort by entry index, keep a trade
 * only if it enters strictly after the previously kept same-side trade
 * exits. Exact duplicates collapse to one.
 */
export function effectiveTrades(trades, barTimes, durationMs) {
    const mapped = [];
    for (const trade of trades) {
        const entryIdx = barIndexAt(barTimes, Date.parse(trade.entryTime), durationMs);
        const exitIdx = barIndexAt(barTimes, Date.parse(trade.exitTime), durationMs);
        if (entryIdx < 0 || exitIdx < 0)
            continue;
        mapped.push({ trade, entryIdx, exitIdx });
    }
    mapped.sort((a, b) => a.entryIdx - b.entryIdx || a.exitIdx - b.exitIdx);
    const kept = [];
    const lastExitBySide = { long: -1, short: -1 };
    for (const window of mapped) {
        if (window.entryIdx > lastExitBySide[window.trade.side]) {
            kept.push(window);
            lastExitBySide[window.trade.side] = window.exitIdx;
        }
    }
    return {
        reported: trades.length,
        mapped: mapped.length,
        effective: kept.length,
        overlapRatio: mapped.length === 0 ? 0 : 1 - kept.length / mapped.length,
        kept,
    };
}
