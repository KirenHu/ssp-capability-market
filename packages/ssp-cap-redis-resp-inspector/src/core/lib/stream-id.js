const MAX_UINT64 = (1n << 64n) - 1n;
export const MAX_STREAM_ID = `${MAX_UINT64}-${MAX_UINT64}`;
/** Both unsigned-64-bit components remain decimal text across the RPC boundary. */
export function isStreamId(value) {
    const match = /^(0|[1-9]\d{0,19})-(0|[1-9]\d{0,19})$/u.exec(value);
    return match !== null && match[0] === value && BigInt(value.slice(0, value.indexOf('-'))) <= MAX_UINT64 && BigInt(value.slice(value.indexOf('-') + 1)) <= MAX_UINT64;
}
/** Inputs have already passed isStreamId; compare pairs, never JS numbers. */
export function compareStreamIds(left, right) {
    const part = (id) => [BigInt(id.slice(0, id.indexOf('-'))), BigInt(id.slice(id.indexOf('-') + 1))];
    const a = part(left), b = part(right);
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}
export function isStreamRange(start, end) {
    return (start === '-' || isStreamId(start)) && (end === '+' || isStreamId(end)) && (start === '-' || end === '+' || compareStreamIds(start, end) <= 0);
}
export function withinStreamRange(id, start, end) {
    return (start === '-' || compareStreamIds(id, start) >= 0) && (end === '+' || compareStreamIds(id, end) <= 0);
}
