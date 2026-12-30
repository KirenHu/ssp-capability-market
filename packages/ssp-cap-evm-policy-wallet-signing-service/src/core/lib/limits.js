import { createRequire as __sspCreateRequire } from 'node:module';
const __sspEthers = __sspCreateRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url))('ethers');
/**
 * Hard wallet limits: the user's "never exceed" rules.
 *
 * The signing policy decides *who decides* (sign automatically, ask a human,
 * refuse). Limits sit on top of it and are absolute: a request that breaks a
 * limit is refused even if a rule would auto-sign it or the human clicks
 * "approve" — approval fatigue and prompt injection cannot talk past them.
 *
 * - `whitelistOnly`: direct transfers (native, token, NFT, payment
 *   authorizations) may only go to trusted contacts or the wallet's own
 *   accounts. Contract interactions are governed by the policy instead.
 * - `usd`: per-transaction / rolling-24h caps on known USD stablecoins
 *   (1 token = 1 USD), summed wallet-wide across chains.
 * - `native`: per-transaction / rolling-24h caps per native coin symbol
 *   (`ETH` covers every ETH-native chain), summed wallet-wide.
 *
 * Testnets are exempt unless `includeTestnets` is set. Limits are edited only
 * in the settings panel; model tools can read them but never loosen them.
 *
 * @module ssp-evm-wallet-core/limits
 */
const { parseUnits } = __sspEthers;
import { getChain, listChains } from './chains.js';
import { knownTokens } from './tokens.js';
/** Intents that hand assets directly to a recipient or a pulling spender (whitelist scope). */
const DIRECT_TRANSFER_INTENTS = [
    'native-transfer',
    'token-transfer',
    'nft-transfer',
    'transfer-authorization',
    'permit-transfer',
];
/** Intents whose `amount` actually leaves the wallet (USD cap scope). */
const SPENDING_TOKEN_INTENTS = ['token-transfer', 'transfer-authorization', 'permit-transfer'];
const WINDOW_MS = 24 * 60 * 60 * 1000;
/** Fixed-point precision used to compare stablecoins with different decimals. */
const USD_DECIMALS = 18;
/** Default stablecoin caps (USD): small amounts per transaction and per day. */
export const DEFAULT_USD_CAP = { perTx: '100', perDay: '1000' };
/** Default cap for every native coin, in whole coins. */
export const DEFAULT_NATIVE_CAP = { perTx: '1', perDay: '100' };
/**
 * The limits a fresh wallet starts with: the small-amount profile — 100 USD
 * per transaction / 1000 USD per day on stablecoins, and 1 / 100 coins on
 * every native coin the wallet knows. Testnets stay exempt by default.
 */
export function defaultLimits() {
    const native = {};
    for (const chain of listChains()) {
        if (!chain.testnet)
            native[chain.symbol.toUpperCase()] = { ...DEFAULT_NATIVE_CAP };
    }
    const usd = { ...DEFAULT_USD_CAP };
    return {
        version: 1,
        updatedAt: new Date().toISOString(),
        whitelistOnly: false,
        usd,
        native,
        auto: defaultAutoBand({ usd, native }),
    };
}
/** A tenth of one decimal amount (exact, no float rounding). */
function tenth(amount) {
    // Invalid input is left for validateLimits to report, not parsed here.
    if (amount === undefined || !AMOUNT_RE.test(amount))
        return undefined;
    const scaled = parseUnits(amount, 18) / 10n;
    return formatFixed(scaled, 18);
}
/** The automatic budget that follows a hard ceiling: a tenth of every cap. */
export function defaultAutoBand(hard) {
    const native = {};
    for (const [symbol, cap] of Object.entries(hard.native)) {
        const perTx = tenth(cap.perTx);
        const perDay = tenth(cap.perDay);
        if (perTx !== undefined || perDay !== undefined)
            native[symbol] = { ...(perTx !== undefined ? { perTx } : {}), ...(perDay !== undefined ? { perDay } : {}) };
    }
    const usd = {};
    const usdTx = tenth(hard.usd.perTx);
    const usdDay = tenth(hard.usd.perDay);
    if (usdTx !== undefined)
        usd.perTx = usdTx;
    if (usdDay !== undefined)
        usd.perDay = usdDay;
    return { usd, native };
}
/** Decimal strings only: no signs, exponents, separators, or units. */
const AMOUNT_RE = /^(0|[1-9]\d{0,17})(\.\d{1,18})?$/;
function capErrors(cap, path) {
    if (cap === undefined)
        return [];
    if (cap === null || typeof cap !== 'object' || Array.isArray(cap))
        return [`${path} must be an object`];
    const errors = [];
    for (const [key, value] of Object.entries(cap)) {
        if (key !== 'perTx' && key !== 'perDay')
            errors.push(`${path}.${key} is not a known cap`);
        else if (value !== undefined && (typeof value !== 'string' || !AMOUNT_RE.test(value))) {
            errors.push(`${path}.${key} must be a plain decimal amount like "250" or "0.5"`);
        }
    }
    return errors;
}
/** Structural validation; returns human-readable problems (empty when valid). */
export function validateLimits(input) {
    if (input === null || typeof input !== 'object')
        return ['limits must be an object'];
    const limits = input;
    const errors = [];
    if (limits.version !== 1)
        errors.push('version must be 1');
    if (typeof limits.whitelistOnly !== 'boolean')
        errors.push('whitelistOnly must be a boolean');
    if (limits.includeTestnets !== undefined && typeof limits.includeTestnets !== 'boolean')
        errors.push('includeTestnets must be a boolean');
    errors.push(...capErrors(limits.usd ?? {}, 'usd'));
    if (limits.native === null || typeof limits.native !== 'object' || Array.isArray(limits.native))
        errors.push('native must be an object');
    else {
        for (const [symbol, cap] of Object.entries(limits.native)) {
            if (!/^[A-Z][A-Z0-9]{1,9}$/.test(symbol))
                errors.push(`native.${symbol}: symbol must be upper-case, e.g. "ETH"`);
            errors.push(...capErrors(cap, `native.${symbol}`));
        }
    }
    if (limits.auto !== undefined) {
        if (limits.auto === null || typeof limits.auto !== 'object')
            errors.push('auto must be an object');
        else {
            errors.push(...capErrors(limits.auto.usd ?? {}, 'auto.usd'));
            for (const [symbol, cap] of Object.entries(limits.auto.native ?? {}))
                errors.push(...capErrors(cap, `auto.native.${symbol}`));
        }
    }
    return errors;
}
/** Normalize a partial document (UI / file input) into a full, validated one. Throws on invalid input. */
export function normalizeLimits(input) {
    const raw = (input ?? {});
    const clean = (cap) => {
        const out = {};
        if (cap?.perTx !== undefined && cap.perTx !== '')
            out.perTx = cap.perTx.trim();
        if (cap?.perDay !== undefined && cap.perDay !== '')
            out.perDay = cap.perDay.trim();
        return out;
    };
    const native = {};
    for (const [symbol, cap] of Object.entries(raw.native ?? {})) {
        const cleaned = clean(cap);
        if (cleaned.perTx !== undefined || cleaned.perDay !== undefined)
            native[symbol.trim().toUpperCase()] = cleaned;
    }
    const hard = { usd: clean(raw.usd), native };
    const autoNative = {};
    for (const [symbol, cap] of Object.entries(raw.auto?.native ?? {})) {
        const cleaned = clean(cap);
        if (cleaned.perTx !== undefined || cleaned.perDay !== undefined)
            autoNative[symbol.trim().toUpperCase()] = cleaned;
    }
    const limits = {
        version: 1,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        whitelistOnly: raw.whitelistOnly === true,
        ...hard,
        // A document without an automatic budget (written before it existed) gets the default one.
        auto: raw.auto === undefined ? defaultAutoBand(hard) : { usd: clean(raw.auto.usd), native: autoNative },
        ...(raw.includeTestnets === true ? { includeTestnets: true } : {}),
    };
    const errors = validateLimits(limits);
    if (errors.length > 0)
        throw new Error(`invalid limits: ${errors.join('; ')}`);
    return limits;
}
function capValue(amount, decimals) {
    return amount === undefined ? undefined : parseUnits(amount, decimals);
}
/** Stablecoin metadata for a token on a chain, from the curated registry. */
function stableToken(chainId, token) {
    if (chainId === undefined || token === undefined)
        return undefined;
    const wanted = token.toLowerCase();
    const found = knownTokens(chainId).find((entry) => entry.stable === true && entry.address.toLowerCase() === wanted);
    return found === undefined ? undefined : { decimals: found.decimals, symbol: found.symbol };
}
/** Scale an atomic stablecoin amount to {@link USD_DECIMALS}. */
function toUsdFixed(amount, decimals) {
    return decimals <= USD_DECIMALS ? amount * 10n ** BigInt(USD_DECIMALS - decimals) : amount / 10n ** BigInt(decimals - USD_DECIMALS);
}
function formatFixed(value, decimals) {
    const negative = value < 0n;
    const abs = negative ? -value : value;
    const base = 10n ** BigInt(decimals);
    const whole = abs / base;
    const fraction = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '');
    return `${negative ? '-' : ''}${whole.toString()}${fraction.length > 0 ? `.${fraction}` : ''}`;
}
function isExempt(limits, chainId) {
    if (limits.includeTestnets === true || chainId === undefined)
        return false;
    return getChain(chainId)?.testnet === true;
}
/** USD stablecoins spent wallet-wide in the window (18-decimal fixed point). */
function usdSpent(events, now) {
    let total = 0n;
    for (const event of events) {
        if (event.ts < now - WINDOW_MS || event.token === undefined || event.tokenAmount === undefined)
            continue;
        const stable = stableToken(event.chainId, event.token);
        if (stable !== undefined)
            total += toUsdFixed(BigInt(event.tokenAmount), stable.decimals);
    }
    return total;
}
/** Native coin of one symbol spent wallet-wide in the window (wei). */
function nativeSpent(events, symbol, now) {
    let total = 0n;
    for (const event of events) {
        if (event.ts < now - WINDOW_MS)
            continue;
        if ((getChain(event.chainId)?.symbol ?? 'ETH') === symbol)
            total += BigInt(event.valueWei);
    }
    return total;
}
/**
 * Check one signing request against one band of the limits. Pure: reads only
 * its arguments. Returns the first violated cap with a user-facing reason.
 *
 * `band: 'hard'` checks the hard ceiling (and the transfer whitelist);
 * `band: 'auto'` checks the automatic budget only.
 */
export function checkLimits(limits, request, context, now = Date.now(), band = 'hard') {
    if (isExempt(limits, request.chainId))
        return { ok: true };
    const { intent } = request;
    const caps = band === 'auto' ? limits.auto : limits;
    const label = band === 'auto' ? 'auto.' : '';
    if (band === 'hard' && limits.whitelistOnly && DIRECT_TRANSFER_INTENTS.includes(intent.kind)) {
        // A Permit2 signature transfer names no recipient: the spender chooses
        // where the tokens go, so the spender itself must be trusted.
        const recipient = intent.recipient ?? (intent.kind === 'permit-transfer' ? intent.spender : undefined);
        if (recipient === undefined || !context.isWhitelisted(recipient)) {
            return {
                ok: false,
                code: 'RECIPIENT_NOT_WHITELISTED',
                limit: 'whitelist',
                reason: `transfer whitelist is on and ${recipient ?? 'the recipient'} is not a trusted contact`,
            };
        }
    }
    const value = request.valueWei ?? 0n;
    if (value > 0n) {
        const chain = request.chainId !== undefined ? getChain(request.chainId) : undefined;
        const symbol = chain?.symbol ?? 'ETH';
        const decimals = chain?.decimals ?? 18;
        const cap = caps.native[symbol];
        const perTx = capValue(cap?.perTx, decimals);
        if (perTx !== undefined && value > perTx) {
            return {
                ok: false,
                code: 'LIMIT_EXCEEDED',
                limit: `${label}native.${symbol}.perTx`,
                reason: `${formatFixed(value, decimals)} ${symbol} exceeds the per-transaction limit of ${cap?.perTx ?? ''} ${symbol}`,
            };
        }
        const perDay = capValue(cap?.perDay, decimals);
        if (perDay !== undefined) {
            const spent = nativeSpent(context.recentSpend, symbol, now);
            if (spent + value > perDay) {
                return {
                    ok: false,
                    code: 'LIMIT_EXCEEDED',
                    limit: `${label}native.${symbol}.perDay`,
                    reason: `${formatFixed(value, decimals)} ${symbol} would bring today's total to ${formatFixed(spent + value, decimals)} ${symbol}, over the daily limit of ${cap?.perDay ?? ''} ${symbol}`,
                };
            }
        }
    }
    if (SPENDING_TOKEN_INTENTS.includes(intent.kind) && intent.amount !== undefined) {
        const stable = stableToken(request.chainId, intent.token);
        if (stable !== undefined) {
            const amount = toUsdFixed(BigInt(intent.amount), stable.decimals);
            const perTx = capValue(caps.usd.perTx, USD_DECIMALS);
            if (perTx !== undefined && amount > perTx) {
                return {
                    ok: false,
                    code: 'LIMIT_EXCEEDED',
                    limit: `${label}usd.perTx`,
                    reason: `${formatFixed(amount, USD_DECIMALS)} ${stable.symbol} exceeds the per-transaction limit of $${caps.usd.perTx ?? ''}`,
                };
            }
            const perDay = capValue(caps.usd.perDay, USD_DECIMALS);
            if (perDay !== undefined) {
                const spent = usdSpent(context.recentSpend, now);
                if (spent + amount > perDay) {
                    return {
                        ok: false,
                        code: 'LIMIT_EXCEEDED',
                        limit: `${label}usd.perDay`,
                        reason: `${formatFixed(amount, USD_DECIMALS)} ${stable.symbol} would bring today's stablecoin total to $${formatFixed(spent + amount, USD_DECIMALS)}, over the daily limit of $${caps.usd.perDay ?? ''}`,
                    };
                }
            }
        }
    }
    return { ok: true };
}
/** Wallet-wide usage against each configured daily cap (for the settings panel). */
export function limitUsage(limits, recentSpend, now = Date.now()) {
    const nativeSpentToday = {};
    for (const symbol of Object.keys(limits.native))
        nativeSpentToday[symbol] = formatFixed(nativeSpent(recentSpend, symbol, now), 18);
    return { usdSpentToday: formatFixed(usdSpent(recentSpend, now), USD_DECIMALS), nativeSpentToday };
}
function capTightened(prev, next, decimals) {
    if (prev === undefined)
        return true; // adding (or keeping no) cap never loosens
    if (next === undefined)
        return false; // removing a cap loosens
    return parseUnits(next, decimals) <= parseUnits(prev, decimals);
}
/**
 * Whether `next` is at least as strict as `prev` everywhere. Tightening needs
 * no step-up confirmation; anything else must be re-confirmed with the PIN.
 */
export function isTighteningLimits(prev, next) {
    if (prev.whitelistOnly && !next.whitelistOnly)
        return false;
    if (prev.includeTestnets === true && next.includeTestnets !== true)
        return false;
    if (!capTightened(prev.usd.perTx, next.usd.perTx, USD_DECIMALS))
        return false;
    if (!capTightened(prev.usd.perDay, next.usd.perDay, USD_DECIMALS))
        return false;
    for (const [symbol, cap] of Object.entries(prev.native)) {
        const after = next.native[symbol];
        if (!capTightened(cap.perTx, after?.perTx, 18))
            return false;
        if (!capTightened(cap.perDay, after?.perDay, 18))
            return false;
    }
    // The automatic budget is part of the same ceiling: loosening it needs the PIN too.
    const prevAuto = prev.auto ?? { usd: {}, native: {} };
    const nextAuto = next.auto ?? { usd: {}, native: {} };
    if (!capTightened(prevAuto.usd.perTx, nextAuto.usd.perTx, USD_DECIMALS))
        return false;
    if (!capTightened(prevAuto.usd.perDay, nextAuto.usd.perDay, USD_DECIMALS))
        return false;
    for (const [symbol, cap] of Object.entries(prevAuto.native)) {
        const after = nextAuto.native[symbol];
        if (!capTightened(cap.perTx, after?.perTx, 18))
            return false;
        if (!capTightened(cap.perDay, after?.perDay, 18))
            return false;
    }
    return true;
}
/** Whether any limit is configured at all. */
export function hasLimits(limits) {
    return (limits.whitelistOnly ||
        limits.usd.perTx !== undefined ||
        limits.usd.perDay !== undefined ||
        Object.values(limits.native).some((cap) => cap.perTx !== undefined || cap.perDay !== undefined));
}
//# sourceMappingURL=limits.js.map