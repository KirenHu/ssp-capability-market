/**
 * Pure Three-Way Travel Reconciler & Formula-Safe XLSX Exporter
 * Ported from upstream lib/plugin/tools.js with zero host framework dependencies.
 */
import fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { duplicateTrips, parseCards, parseInvoices, parseTrips } from './travel.js';
import { safeExportPath } from './safe-path.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..', '..');
const vendorRequire = createRequire(path.join(PKG_ROOT, 'vendor', 'index.cjs'));

const FORMULA_LEAD = /^[=+\-@\t\r\n]/u;
const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;

export function neutralizeSpreadsheetFormula(value) {
    if (typeof value !== 'string') return value;
    if (value === '' || !FORMULA_LEAD.test(value)) return value;
    if (PLAIN_NUMBER.test(value) && Number.isFinite(Number(value))) return value;
    return `'${value}`;
}

function sanitizeRowForSheet(row) {
    const out = {};
    for (const [k, v] of Object.entries(row)) {
        out[k] = typeof v === 'string' ? neutralizeSpreadsheetFormula(v) : v;
    }
    return out;
}

export function loadTenantState(dataDir) {
    const stateFile = path.join(dataDir, 'travel-state.json');
    if (!fs.existsSync(stateFile)) {
        return { trips: {}, invoices: {}, cards: {}, matches: {} };
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        return {
            trips: parsed?.trips || {},
            invoices: parsed?.invoices || {},
            cards: parsed?.cards || {},
            matches: parsed?.matches || {},
        };
    } catch {
        return { trips: {}, invoices: {}, cards: {}, matches: {} };
    }
}

export function saveTenantState(dataDir, state) {
    const stateFile = path.join(dataDir, 'travel-state.json');
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, stateFile);
    return stateFile;
}

export function detectCrossTripReuse(invoices, cards) {
    const group = (rows) => {
        const m = new Map();
        for (const r of rows) {
            const set = m.get(r.id) ?? new Set();
            set.add(r.trip);
            m.set(r.id, set);
        }
        return [...m.entries()]
            .filter(([, s]) => s.size > 1)
            .map(([id, trips]) => ({ id, trips: [...trips].sort() }))
            .sort((x, y) => x.id.localeCompare(y.id));
    };
    return {
        invoice_reuse: group(invoices.map((x) => ({ id: x.invoice_id, trip: x.trip_id }))),
        card_reuse: group(cards.map((x) => ({ id: x.txn_id, trip: x.trip_id }))),
    };
}

export async function runThreeWayReconciliation({
    dataDir,
    tripsCsv,
    invoicesCsv,
    cardsCsv,
    maxOrderCents,
    requireInvoice = true,
    dailyCapCents,
    exportFilename,
    resetState = true,
}) {
    const trips = tripsCsv ? parseTrips(tripsCsv) : [];
    const invs = invoicesCsv ? parseInvoices(invoicesCsv) : [];
    const cards = cardsCsv ? parseCards(cardsCsv) : [];

    // Pre-ingest cross-trip reuse check (before invoice_id / txn_id dedup masks double-claim!)
    const reuse = detectCrossTripReuse(invs, cards);

    const state = resetState
        ? { trips: {}, invoices: {}, cards: {}, matches: {} }
        : loadTenantState(dataDir);

    const dup = duplicateTrips(trips);
    const issues = dup.map((d) => ({
        code: 'E_TRAVEL_TRIP_DUPLICATE',
        trip_id: d.trip_id,
        occurrences: d.occurrences,
    }));

    let skipped = 0;
    const duplicateIds = new Set(dup.map((d) => d.trip_id));
    const occurrence = new Map();
    for (const x of trips) {
        const ordinal = (occurrence.get(x.trip_id) ?? 0) + 1;
        occurrence.set(x.trip_id, ordinal);
        const key = duplicateIds.has(x.trip_id) ? `${x.trip_id}#${ordinal}` : x.trip_id;
        if (state.trips[key]) {
            skipped += 1;
            continue;
        }
        state.trips[key] = x;
    }
    for (const x of invs) {
        // Keep cross-trip reuse records distinct under composite key if reused across trips
        const key = state.invoices[x.invoice_id] && state.invoices[x.invoice_id].trip_id !== x.trip_id
            ? `${x.invoice_id}@${x.trip_id}`
            : x.invoice_id;
        if (state.invoices[key]) {
            skipped += 1;
            continue;
        }
        state.invoices[key] = x;
    }
    for (const x of cards) {
        const key = state.cards[x.txn_id] && state.cards[x.txn_id].trip_id !== x.trip_id
            ? `${x.txn_id}@${x.trip_id}`
            : x.txn_id;
        if (state.cards[key]) {
            skipped += 1;
            continue;
        }
        state.cards[key] = x;
    }

    const ingestSummary = {
        trips: trips.length,
        invoices: invs.length,
        cards: cards.length,
        skipped,
        duplicate_trips: dup.reduce((n, d) => n + d.occurrences - 1, 0),
        issues,
    };

    const allTrips = Object.values(state.trips);
    const allInvs = Object.values(state.invoices);
    const allCards = Object.values(state.cards);

    // Three-way match (±1 cent tolerance)
    const seen = new Set();
    let matched = 0;
    let exceptions = 0;
    let dupMatchCount = 0;
    const matchRecords = [];
    const reusedInvoiceIds = new Set(reuse.invoice_reuse.map((r) => r.id));
    const reusedCardIds = new Set(reuse.card_reuse.map((r) => r.id));

    for (const t of allTrips) {
        if (seen.has(t.trip_id)) {
            dupMatchCount += 1;
            continue;
        }
        seen.add(t.trip_id);
        const tripInvs = allInvs.filter((x) => x.trip_id === t.trip_id);
        const tripCards = allCards.filter((x) => x.trip_id === t.trip_id);
        const inv = tripInvs[0];
        const card = tripCards[0];
        const duplicatePayment = tripInvs.length > 1 || tripCards.length > 1;
        const invoiceReused = inv ? reusedInvoiceIds.has(inv.invoice_id) : false;
        const cardReused = card ? reusedCardIds.has(card.txn_id) : false;
        const i = inv?.amount_cents ?? 0;
        const c = card?.amount_cents ?? 0;
        const tripDelta = i - t.amount_cents;
        const invDelta = c - i;
        const ok =
            !duplicatePayment &&
            !invoiceReused &&
            !cardReused &&
            Math.abs(tripDelta) <= 1 &&
            Math.abs(invDelta) <= 1 &&
            Boolean(inv) &&
            Boolean(card);
        if (ok) matched += 1;
        else exceptions += 1;

        const reason = ok
            ? 'ok'
            : !inv
                ? 'invoice_missing'
                : !card
                    ? 'card_missing'
                    : invoiceReused
                        ? 'invoice_reused_across_trips'
                        : cardReused
                            ? 'card_reused_across_trips'
                            : tripInvs.length > 1
                                ? 'invoice_duplicate'
                                : tripCards.length > 1
                                    ? 'card_duplicate'
                                    : 'amount_mismatch';

        const rec = {
            match_id: `m_${t.trip_id}`,
            trip_id: t.trip_id,
            invoice_id: inv?.invoice_id ?? '',
            card_id: card?.txn_id ?? '',
            order_cents: t.amount_cents,
            invoice_cents: i,
            card_cents: c,
            trip_delta_cents: tripDelta,
            invoice_delta_cents: invDelta,
            state: ok ? 'matched' : 'exception',
            reason,
            created_at: new Date().toISOString(),
        };
        state.matches[rec.match_id] = rec;
        matchRecords.push(rec);
    }

    // Same-trip duplicate invoice/card check
    const duplicates = [];
    const countByTrip = (list) => {
        const m = new Map();
        for (const item of list) m.set(item.trip_id, (m.get(item.trip_id) ?? 0) + 1);
        return m;
    };
    for (const [tripId, count] of countByTrip(allInvs)) {
        if (count > 1) duplicates.push({ kind: 'invoice', trip_id: tripId, count });
    }
    for (const [tripId, count] of countByTrip(allCards)) {
        if (count > 1) duplicates.push({ kind: 'card', trip_id: tripId, count });
    }

    // Policy check
    const violations = [];
    let checked = 0;
    const seenPolicy = new Set();
    for (const t of allTrips) {
        if (seenPolicy.has(t.trip_id)) continue;
        seenPolicy.add(t.trip_id);
        checked += 1;
        if (typeof maxOrderCents === 'number' && Number.isFinite(maxOrderCents) && t.amount_cents > maxOrderCents) {
            violations.push({ trip_id: t.trip_id, reason: 'over_policy', amount_cents: t.amount_cents, limit_cents: maxOrderCents });
        }
        if (requireInvoice && !allInvs.some((x) => x.trip_id === t.trip_id)) {
            violations.push({ trip_id: t.trip_id, reason: 'missing_invoice' });
        }
    }

    // Daily limit check (optional)
    let dailyLimit = null;
    if (typeof dailyCapCents === 'number' && Number.isFinite(dailyCapCents)) {
        const buckets = new Map();
        const seenDaily = new Set();
        for (const t of allTrips) {
            if (seenDaily.has(t.trip_id)) continue;
            seenDaily.add(t.trip_id);
            const key = JSON.stringify([t.employee, t.date]);
            const cell = buckets.get(key) ?? { employee: t.employee, date: t.date, total_cents: 0 };
            cell.total_cents += t.amount_cents;
            buckets.set(key, cell);
        }
        const over = [];
        for (const cell of buckets.values()) {
            if (cell.total_cents > dailyCapCents) {
                over.push({ ...cell, over_by_cents: cell.total_cents - dailyCapCents });
            }
        }
        dailyLimit = {
            days: buckets.size,
            cap_cents: dailyCapCents,
            over_limit: over.sort((x, y) => y.over_by_cents - x.over_by_cents),
        };
    }

    saveTenantState(dataDir, state);

    let exportPathAbs = null;
    if (exportFilename) {
        const XLSX = vendorRequire('xlsx');
        const safeTrips = allTrips.map(sanitizeRowForSheet);
        const safeMatches = matchRecords.map(sanitizeRowForSheet);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(safeTrips), 'Trips');
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(safeMatches), 'Matches');
        const exportDir = path.join(dataDir, 'exports');
        exportPathAbs = await safeExportPath(exportDir, exportFilename);
        const buf = Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
        await writeFile(exportPathAbs, buf);
    }

    return {
        ingest: ingestSummary,
        match: {
            matched,
            exceptions,
            duplicate_trips: dupMatchCount,
            records: matchRecords,
        },
        duplicates,
        reuse,
        policy: { checked, violations },
        ...(dailyLimit ? { daily_limit: dailyLimit } : {}),
        exportPathAbs,
        tripsParsed: allTrips,
    };
}
