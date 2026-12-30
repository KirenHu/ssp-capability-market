export class TravelError extends Error {
    code;
    constructor(code, message, next) { super(next ? `${message}（${code}）｜下一步：${next}` : `${message}（${code}）`); this.name = 'TravelError'; this.code = code; }
}
export function cents(raw) { const v = raw.trim().replace(/[¥￥,\s]/g, ''); const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(v); if (!m)
    throw new TravelError('E_TRAVEL_CSV_INVALID', `金额“${raw}”读不懂`, '把金额改成 1234.56 这样的纯数字，最多两位小数'); return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'))); }
/** RFC 4180 CSV reader (quoted commas/newlines, doubled quotes, BOM and CRLF). */
export function parseCsvRows(text) {
    const source = text.replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    let quoteClosed = false;
    const fail = (message) => { throw new TravelError('E_TRAVEL_CSV_INVALID', message); };
    for (let i = 0; i < source.length; i += 1) {
        const ch = source[i];
        if (quoted) {
            if (ch === '"') {
                if (source[i + 1] === '"') {
                    field += '"';
                    i += 1;
                }
                else {
                    quoted = false;
                    quoteClosed = true;
                }
            }
            else
                field += ch;
            continue;
        }
        if (quoteClosed && ch !== ',' && ch !== '\r' && ch !== '\n')
            fail('CSV 引号结束后还有多余字符');
        if (ch === '"') {
            if (field.trim() !== '')
                fail('CSV 字段中间出现未转义的双引号');
            field = '';
            quoted = true;
            continue;
        }
        if (ch === ',') {
            row.push(field.trim());
            field = '';
            quoteClosed = false;
            continue;
        }
        if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && source[i + 1] === '\n')
                i += 1;
            row.push(field.trim());
            field = '';
            quoteClosed = false;
            if (!(row.length === 1 && row[0] === ''))
                rows.push(row);
            row = [];
            continue;
        }
        field += ch;
    }
    if (quoted)
        fail('CSV 引号没有闭合');
    if (field !== '' || row.length > 0) {
        row.push(field.trim());
        if (!(row.length === 1 && row[0] === ''))
            rows.push(row);
    }
    return rows;
}
function rows(t) { const l = parseCsvRows(t); if (l.length < 2)
    throw new TravelError('E_TRAVEL_CSV_INVALID', 'CSV needs header+rows'); return l; }
function validDate(raw) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw); if (!m)
    return false; const y = Number(m[1]), month = Number(m[2]), day = Number(m[3]); const d = new Date(Date.UTC(y, month - 1, day)); return d.getUTCFullYear() === y && d.getUTCMonth() === month - 1 && d.getUTCDate() === day; }
function headerIndex(h, n) { const i = h.indexOf(n); if (i < 0)
    throw new TravelError('E_TRAVEL_CSV_INVALID', `CSV 缺少 ${n} 列`, '按 README 的列名补齐第一行表头后重跑'); return i; }
export function parseTrips(t) {
    const r = rows(t);
    const h = r[0].map(x => x.toLowerCase());
    const ti = headerIndex(h, 'trip_id'), ei = headerIndex(h, 'employee'), oi = headerIndex(h, 'origin'), di = headerIndex(h, 'destination'), dti = headerIndex(h, 'date'), ai = headerIndex(h, 'amount');
    return r.slice(1).map(c => { const trip = { trip_id: c[ti] ?? '', employee: c[ei] ?? '', origin: c[oi] ?? '', destination: c[di] ?? '', date: c[dti] ?? '', amount_cents: cents(c[ai] ?? '') }; if (!trip.trip_id)
        throw new TravelError('E_TRAVEL_CSV_INVALID', '行程行缺少 trip_id', '给每一行填上唯一 trip_id（如 TRIP-1001）后重跑'); if (!validDate(trip.date))
        throw new TravelError('E_TRAVEL_CSV_INVALID', `行程日期“${trip.date}”不是有效日期`, '日期写成 YYYY-MM-DD'); return trip; });
}
export function parseInvoices(t) {
    const r = rows(t);
    const h = r[0].map(x => x.toLowerCase());
    const ii = headerIndex(h, 'invoice_id'), ti = headerIndex(h, 'trip_id'), ai = headerIndex(h, 'amount');
    return r.slice(1).map(c => { const invoice = { invoice_id: c[ii] ?? '', trip_id: c[ti] ?? '', amount_cents: cents(c[ai] ?? '') }; if (!invoice.invoice_id)
        throw new TravelError('E_TRAVEL_CSV_INVALID', 'empty invoice_id'); return invoice; });
}
export function parseCards(t) {
    const r = rows(t);
    const h = r[0].map(x => x.toLowerCase());
    const ti = headerIndex(h, 'txn_id'), tri = headerIndex(h, 'trip_id'), ai = headerIndex(h, 'amount');
    return r.slice(1).map(c => { const card = { txn_id: c[ti] ?? '', trip_id: c[tri] ?? '', amount_cents: cents(c[ai] ?? '') }; if (!card.txn_id)
        throw new TravelError('E_TRAVEL_CSV_INVALID', 'empty txn_id'); return card; });
}
/** Duplicate trip ids in the raw CSV rows; the first occurrence is kept, the rest are reported. */
export function duplicateTrips(trips) {
    const counts = new Map();
    for (const trip of trips)
        counts.set(trip.trip_id, (counts.get(trip.trip_id) ?? 0) + 1);
    return [...counts.entries()].filter(([, occurrences]) => occurrences > 1).map(([trip_id, occurrences]) => ({ trip_id, occurrences }));
}
