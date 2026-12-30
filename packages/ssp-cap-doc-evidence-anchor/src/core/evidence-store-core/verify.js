/**
 * Record verification — the part that needs the bytes.
 *
 * `validateRep` is pure: it cannot know whether a stored object still hashes to
 * its recorded address. `verifyRecord` reads every snapshot back, recomputes
 * the address, re-locates every quoted evidence anchor, and re-checks the manifest seal.
 * A mismatch is a hard failure: the verifier never "repairs" a hash to make a
 * report pass.
 *
 * @module evidence-store-core/verify
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyAuditChain } from "./audit.js";
import { normalizeText } from "./claim.js";
import { hashRefHex, isHashRef, sha256Hex } from "./hash.js";
import { verifyManifestSeal } from "./manifest.js";
import { repErrors, validateRep } from "./validate.js";
/** True for a plain non-array object. */
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Media types whose bytes are decoded as UTF-8 text. */
const TEXTUAL = new Set([
    'text/html',
    'text/x-latex',
    'text/plain',
    'text/markdown',
    'text/csv',
    'application/json',
    'application/x-ndjson',
    'application/x-bibtex',
    'application/xml',
    'text/xml',
]);
/**
 * Whether a snapshot's bytes can be decoded as text for quote/number checks.
 * @param mediaType - the snapshot media type.
 * @returns true for textual media types.
 */
export function isTextualMediaType(mediaType) {
    return TEXTUAL.has(mediaType);
}
/**
 * Read the stored snapshot text when the media type is textual.
 * @param bytes - the stored bytes.
 * @param mediaType - the snapshot media type.
 * @returns the decoded text, or undefined for binary media.
 */
export function decodeSnapshotText(bytes, mediaType) {
    if (!isTextualMediaType(mediaType))
        return undefined;
    return Buffer.from(bytes).toString('utf8');
}
/**
 * A snapshot reader backed by a content-addressed `objects/` directory.
 * @param objectsDir - absolute path of the objects directory.
 * @returns the reader.
 */
export function fileSnapshotReader(objectsDir) {
    const root = path.resolve(objectsDir);
    return {
        async read(snapshotId) {
            try {
                return await readFile(path.join(root, hashRefHex(snapshotId)));
            }
            catch (error) {
                if (error.code === 'ENOENT')
                    return undefined;
                throw error;
            }
        },
    };
}
/** Resolve the reader from options. */
function readerOf(options) {
    if (options.reader !== undefined)
        return options.reader;
    if (options.objectsDir !== undefined)
        return fileSnapshotReader(options.objectsDir);
    return undefined;
}
/** Decode textual snapshots into a map for quote checks. */
async function snapshotTexts(record, reader) {
    const texts = new Map();
    for (const raw of Array.isArray(record.snapshots) ? record.snapshots : []) {
        if (!isRecord(raw) || !isHashRef(raw['snapshotId']) || typeof raw['mediaType'] !== 'string')
            continue;
        const mediaType = raw['mediaType'];
        if (!isTextualMediaType(mediaType))
            continue;
        const bytes = await reader.read(raw['snapshotId']);
        if (bytes === undefined)
            continue;
        const text = decodeSnapshotText(bytes, mediaType);
        if (text !== undefined)
            texts.set(raw['snapshotId'], text);
    }
    return texts;
}
/** Whether a quote occurs verbatim (after normalization) in a decoded text. */
function quoteIn(text, quote) {
    return text !== undefined && normalizeText(text).includes(normalizeText(quote));
}
/**
 * Re-hash every snapshot and re-locate every quoted evidence anchor.
 *
 * The input is typed as `unknown` on purpose: this is the read boundary for
 * untrusted `.rep.json` files, so malformed shapes become failed verification
 * issues rather than exceptions.
 * @param record - a parsed REP v1 record.
 * @param options - byte source and scope.
 * @returns the verification report.
 */
export async function verifyRecord(record, options = {}) {
    const issues = [...validateRep(record).issues];
    const reader = readerOf(options);
    const snapshots = [];
    const anchors = [];
    if (!isRecord(record) ||
        !Array.isArray(record['snapshots']) ||
        !Array.isArray(record['evidence']) ||
        !Array.isArray(record['claims'])) {
        // validateRep already reported record.not_object / record.field_type; there
        // is nothing addressable to re-hash or re-locate.
        return { ok: false, snapshots, anchors, issues };
    }
    const doc = record;
    if (reader !== undefined) {
        for (const [index, raw] of doc.snapshots.entries()) {
            if (!isRecord(raw) || !isHashRef(raw['snapshotId']))
                continue;
            const snapshotId = raw['snapshotId'];
            const recordedBytes = typeof raw['bytes'] === 'number' ? raw['bytes'] : 0;
            const bytes = await reader.read(snapshotId);
            if (bytes === undefined) {
                snapshots.push({ snapshotId, status: 'missing', recordedBytes });
                issues.push({
                    code: 'verify.snapshot_missing',
                    path: `/snapshots/${index}`,
                    message: `stored object for ${snapshotId} is missing`,
                    severity: 'error',
                });
                continue;
            }
            const actual = sha256Hex(bytes);
            const expected = hashRefHex(snapshotId);
            const fact = {
                snapshotId,
                status: actual === expected ? 'ok' : 'tampered',
                recordedBytes,
                actualBytes: bytes.byteLength,
            };
            snapshots.push(fact);
            if (actual !== expected) {
                issues.push({
                    code: 'verify.snapshot_hash_mismatch',
                    path: `/snapshots/${index}`,
                    message: `snapshot ${snapshotId} re-hashes to sha256:${actual} — the record must not be trusted`,
                    severity: 'error',
                });
            }
            if (typeof raw['bytes'] === 'number' && bytes.byteLength !== raw['bytes']) {
                issues.push({
                    code: 'verify.snapshot_size_mismatch',
                    path: `/snapshots/${index}`,
                    message: `snapshot ${snapshotId} is ${bytes.byteLength} bytes, record says ${String(raw['bytes'])}`,
                    severity: 'error',
                });
            }
        }
    }
    else {
        for (const raw of doc.snapshots) {
            if (!isRecord(raw) || !isHashRef(raw['snapshotId']))
                continue;
            snapshots.push({
                snapshotId: raw['snapshotId'],
                status: 'not_checked',
                recordedBytes: typeof raw['bytes'] === 'number' ? raw['bytes'] : 0,
            });
        }
    }
    if (options.verifyQuotes !== false && reader !== undefined) {
        const texts = await snapshotTexts(doc, reader);
        const checkAnchorRange = (rawAnchor, snapshotId, path, label) => {
            const rawRange = rawAnchor['charRange'];
            if (rawRange === undefined)
                return;
            if (!isRecord(rawRange)) {
                issues.push({
                    code: 'verify.anchor_range_invalid',
                    path,
                    message: `anchor ${label} has a non-object charRange`,
                    severity: 'error',
                });
                return;
            }
            const start = rawRange['start'];
            const end = rawRange['end'];
            if (typeof start !== 'number' ||
                typeof end !== 'number' ||
                !Number.isInteger(start) ||
                !Number.isInteger(end) ||
                start < 0 ||
                end <= start) {
                issues.push({
                    code: 'verify.anchor_range_invalid',
                    path,
                    message: `anchor ${label} has an invalid charRange (${String(start)}-${String(end)})`,
                    severity: 'error',
                });
                return;
            }
            if (rawAnchor['kind'] === 'char' && rawAnchor['value'] !== `c.${start}-${end}`) {
                issues.push({
                    code: 'verify.anchor_value_mismatch',
                    path,
                    message: `char anchor ${label} value ${JSON.stringify(rawAnchor['value'])} does not match its charRange ${start}-${end}`,
                    severity: 'error',
                });
            }
            const text = texts.get(snapshotId);
            if (text === undefined)
                return;
            if (end > text.length) {
                issues.push({
                    code: 'verify.anchor_range_out_of_bounds',
                    path,
                    message: `anchor ${label} charRange ${start}-${end} exceeds the snapshot length ${text.length}`,
                    severity: 'error',
                });
                return;
            }
            // charRange is validated for shape/bounds; legacy producers record
            // offsets from different text normalizations, so content alignment is
            // not enforced here (quote presence is checked separately).
        };
        for (const [evidenceIndex, rawEvidence] of doc.evidence.entries()) {
            if (!isRecord(rawEvidence) || !Array.isArray(rawEvidence['anchors']))
                continue;
            const evidenceId = typeof rawEvidence['evidenceId'] === 'string' ? rawEvidence['evidenceId'] : `evidence[${evidenceIndex}]`;
            for (const [anchorIndex, rawAnchor] of rawEvidence['anchors'].entries()) {
                if (!isRecord(rawAnchor))
                    continue;
                const snapshotId = rawAnchor['snapshotId'];
                const value = typeof rawAnchor['value'] === 'string' ? rawAnchor['value'] : '';
                const anchorPath = `/evidence/${evidenceIndex}/anchors/${anchorIndex}`;
                if (isHashRef(snapshotId)) {
                    checkAnchorRange(rawAnchor, snapshotId, anchorPath, `${evidenceId} ${value}`);
                }
                const quote = rawAnchor['quote'];
                if (quote !== undefined && typeof quote !== 'string') {
                    issues.push({
                        code: 'verify.anchor_quote_invalid',
                        path: anchorPath,
                        message: `quote for anchor ${value} of ${evidenceId} must be a string`,
                        severity: 'error',
                    });
                    continue;
                }
                if (typeof quote !== 'string' || quote === '' || !isHashRef(snapshotId))
                    continue;
                const found = quoteIn(texts.get(snapshotId), quote);
                anchors.push({ evidenceId, snapshotId, value, quote, found });
                if (!found) {
                    issues.push({
                        code: 'verify.quote_not_found',
                        path: `/evidence/${evidenceIndex}/anchors`,
                        message: `quote for anchor ${value} of ${evidenceId} is not present verbatim in ${snapshotId}`,
                        severity: 'error',
                    });
                }
            }
        }
        for (const [claimIndex, rawClaim] of doc.claims.entries()) {
            if (!isRecord(rawClaim))
                continue;
            const rawLocator = rawClaim['locator'];
            if (!isRecord(rawLocator))
                continue;
            const quote = rawLocator['quote'];
            const snapshotId = rawLocator['snapshotId'];
            const claimId = typeof rawClaim['claimId'] === 'string' ? rawClaim['claimId'] : `claim[${claimIndex}]`;
            const value = typeof rawLocator['value'] === 'string' ? rawLocator['value'] : '';
            const locatorPath = `/claims/${claimIndex}/locator`;
            if (isHashRef(snapshotId)) {
                checkAnchorRange(rawLocator, snapshotId, locatorPath, `claim ${claimId} ${value}`);
            }
            if (quote !== undefined && typeof quote !== 'string') {
                issues.push({
                    code: 'verify.anchor_quote_invalid',
                    path: locatorPath,
                    message: `locator quote for claim ${claimId} must be a string`,
                    severity: 'error',
                });
                continue;
            }
            if (typeof quote !== 'string' || quote === '' || !isHashRef(snapshotId))
                continue;
            const found = quoteIn(texts.get(snapshotId), quote);
            anchors.push({ evidenceId: claimId, snapshotId, value, quote, found });
            const verdict = typeof rawClaim['verdict'] === 'string' ? rawClaim['verdict'] : undefined;
            const checks = Array.isArray(rawClaim['checks']) ? rawClaim['checks'] : [];
            const explainsAbsence = verdict === 'disproven' || checks.some(check => isRecord(check) && check['check'] === 'quote-span' && check['status'] === 'fail');
            if (!found && !explainsAbsence) {
                issues.push({
                    code: 'verify.quote_not_found',
                    path: `/claims/${claimIndex}/locator`,
                    message: `locator quote for claim ${claimId} is not present verbatim in ${snapshotId}`,
                    severity: 'error',
                });
            }
        }
    }
    let manifestSeal;
    if (isRecord(doc.manifest)) {
        try {
            manifestSeal = verifyManifestSeal(doc.manifest);
        }
        catch {
            // validateRep reports the uncomputable seal; keep the verification report
            // honest instead of throwing on a hostile manifest.
            manifestSeal = { ok: false, expected: '(uncomputable)' };
        }
    }
    const audit = doc.audit;
    if (Array.isArray(audit) && audit.length > 0) {
        for (const defect of verifyAuditChain(audit)) {
            if (defect.code === 'event.duplicate_id')
                continue;
            issues.push({
                code: 'verify.audit_chain',
                path: `/audit/${defect.index}`,
                message: defect.message,
                severity: 'error',
            });
        }
    }
    return {
        ok: repErrors({ ok: false, issues }).length === 0,
        ...(typeof doc.recordId === 'string' ? { recordId: doc.recordId } : {}),
        ...(manifestSeal === undefined ? {} : { manifestSeal }),
        snapshots,
        anchors,
        issues,
    };
}
/**
 * Verify a record file: read it, hash the exact bytes, verify its content.
 * @param file - path of a `.rep.json` record.
 * @param options - byte source and scope.
 * @returns the verification report plus the file hash.
 */
export async function verifyRecordFile(file, options = {}) {
    const bytes = await readFile(file);
    const fileHash = sha256Hex(bytes);
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString('utf8'));
    }
    catch (error) {
        return {
            ok: false,
            fileHash,
            snapshots: [],
            anchors: [],
            issues: [
                {
                    code: 'record.not_json',
                    path: '',
                    message: `record file is not valid JSON: ${error.message}`,
                    severity: 'error',
                },
            ],
        };
    }
    const result = await verifyRecord(parsed, options);
    return { ...result, fileHash };
}
/**
 * Resolve the evidence records a claim binds, with their text (used by the
 * store's `verifyClaim`).
 * @param record - the record providing snapshots.
 * @param evidence - the evidence items to reduce.
 * @param reader - the byte source.
 * @returns one entry per evidence, with decoded text.
 */
export async function evidenceTextsOf(record, evidence, reader) {
    const byId = new Map();
    for (const snapshot of record.snapshots)
        byId.set(snapshot.snapshotId, snapshot);
    const result = [];
    for (const item of evidence) {
        const texts = [];
        const textsBySnapshot = {};
        let integrity = 'ok';
        let textual = false;
        for (const snapshotId of item.snapshotIds) {
            const snapshot = byId.get(snapshotId);
            if (snapshot === undefined) {
                integrity = 'missing';
                continue;
            }
            const bytes = await reader.read(snapshotId);
            if (bytes === undefined) {
                integrity = integrity === 'ok' ? 'missing' : integrity;
                continue;
            }
            if (sha256Hex(bytes) !== hashRefHex(snapshotId)) {
                integrity = 'tampered';
                continue;
            }
            const text = decodeSnapshotText(bytes, snapshot.mediaType);
            if (text !== undefined) {
                textual = true;
                texts.push(text);
                textsBySnapshot[snapshotId] = text;
            }
        }
        result.push({ evidenceId: item.evidenceId, texts, textsBySnapshot, integrity, binaryOnly: !textual });
    }
    return result;
}
