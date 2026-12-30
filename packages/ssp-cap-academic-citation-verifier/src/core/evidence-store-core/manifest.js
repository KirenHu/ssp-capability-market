/**
 * Sealed report manifests.
 *
 * The seal is the SHA-256 of the canonical JSON of the manifest with its
 * `integrity` member removed. Anyone holding the manifest file can recompute
 * it, so a changed verdict, claim text hash or evidence binding is detectable
 * without trusting the producer.
 *
 * @module evidence-store-core/manifest
 */
import { sha256Hex, sha256Json, stableId } from "./hash.js";
/** The five verdicts, in canonical order. */
export const VERDICTS = ['verified', 'unverified', 'insufficient', 'contradicted', 'disproven'];
/** True for a plain object (runtime data may come from JSON, not TypeScript). */
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Keep only object-shaped checks. This module is also used by the defensive
 * validator, which must report malformed input instead of throwing on it.
 */
function usableChecks(value) {
    if (!Array.isArray(value))
        return [];
    return value.filter((item) => isPlainObject(item));
}
/**
 * Derive the manifest status of one evidence item from its checks.
 *
 * A `not_found` outcome never yields `ok`: "we could not find it" is not
 * evidence that the source is fine. The precedence is fail > warn >
 * not_found-skipped (unchecked) > pass (ok): one unresolved lookup keeps the
 * whole evidence item honest even when another check passed.
 * @param evidence - the evidence item.
 * @returns its manifest status.
 */
export function evidenceStatusOf(evidence) {
    const checks = usableChecks(evidence?.checks);
    if (checks.length === 0)
        return 'unchecked';
    if (checks.some(check => check.status === 'fail'))
        return 'fail';
    if (checks.some(check => check.status === 'warn'))
        return 'warn';
    if (checks.some(check => check.status === 'skipped' && check.code === 'not_found'))
        return 'unchecked';
    if (checks.some(check => check.status === 'pass'))
        return 'ok';
    return 'unchecked';
}
/** Every check reachable from a record (evidence checks + claim checks). */
function allChecks(record) {
    const checks = [];
    for (const evidence of Array.isArray(record.evidence) ? record.evidence : []) {
        checks.push(...usableChecks(evidence?.checks));
    }
    for (const claim of Array.isArray(record.claims) ? record.claims : []) {
        checks.push(...usableChecks(claim?.checks));
    }
    return checks;
}
/**
 * Summarize a record for the manifest.
 * @param record - the record without its manifest.
 * @returns the aggregate counters.
 */
export function summarizeRecord(record) {
    const verdictCounts = {
        verified: 0,
        unverified: 0,
        insufficient: 0,
        contradicted: 0,
        disproven: 0,
    };
    const claims = Array.isArray(record.claims) ? record.claims : [];
    for (const claim of claims) {
        const verdict = isPlainObject(claim) && typeof claim['verdict'] === 'string' ? claim['verdict'] : 'unverified';
        if (VERDICTS.includes(verdict))
            verdictCounts[verdict] += 1;
        else
            verdictCounts.unverified += 1;
    }
    const checks = allChecks(record);
    return {
        evidenceCount: Array.isArray(record.evidence) ? record.evidence.length : 0,
        claimCount: claims.length,
        snapshotCount: Array.isArray(record.snapshots) ? record.snapshots.length : 0,
        verdictCounts,
        failedChecks: checks.filter(check => check.status === 'fail').length,
        notFoundChecks: checks.filter(check => check.code === 'not_found').length,
    };
}
/**
 * Build an unsealed manifest from a record.
 * @param record - the record without its manifest.
 * @param options - report identity.
 * @returns the manifest (no `integrity` yet).
 */
export function buildManifest(record, options) {
    const generatedAt = options.generatedAt ?? record.createdAt;
    const evidence = record.evidence.map(item => ({
        evidenceId: item.evidenceId,
        snapshotIds: item.snapshotIds,
        status: evidenceStatusOf(item),
    }));
    const claims = record.claims.map(claim => ({
        claimId: claim.claimId,
        textHash: sha256Hex(claim.text),
        verdict: claim.verdict ?? 'unverified',
        evidenceRefs: claim.evidenceRefs,
    }));
    const artifacts = record.artifacts;
    return {
        schemaVersion: 1,
        manifestId: options.manifestId ?? stableId('man', [options.title, options.topic, generatedAt]),
        generatedAt,
        title: options.title,
        topic: options.topic,
        generator: options.generator,
        ...(options.recordFile === undefined ? {} : { recordFile: options.recordFile }),
        evidence,
        claims,
        ...(artifacts === undefined ? {} : { artifacts }),
        summary: summarizeRecord(record),
        ...(options.limitations === undefined ? {} : { limitations: options.limitations }),
    };
}
/**
 * Compute the seal hash: canonical JSON of the manifest without `integrity`.
 * @param manifest - the manifest (sealed or not).
 * @returns the lowercase hex digest.
 */
export function manifestHashOf(manifest) {
    const copy = { ...manifest };
    delete copy['integrity'];
    return sha256Json(copy);
}
/**
 * Attach the seal.
 * @param manifest - the unsealed manifest.
 * @param sealedAt - seal time (defaults to `generatedAt`).
 * @returns the sealed manifest.
 */
export function sealManifest(manifest, sealedAt) {
    return {
        ...manifest,
        integrity: {
            algorithm: 'sha256',
            manifestHash: manifestHashOf(manifest),
            ...(sealedAt === undefined ? {} : { sealedAt }),
        },
    };
}
/**
 * Recompute the seal of a sealed manifest.
 * @param manifest - the manifest to check.
 * @returns the seal comparison.
 */
export function verifyManifestSeal(manifest) {
    const expected = manifestHashOf(manifest);
    const recorded = manifest.integrity?.manifestHash;
    return {
        ok: recorded !== undefined && recorded === expected,
        expected,
        ...(recorded === undefined ? {} : { recorded }),
    };
}
