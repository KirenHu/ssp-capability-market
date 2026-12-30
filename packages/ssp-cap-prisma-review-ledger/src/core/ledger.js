/**
 * The systematic-review ledger: an append-only, hash-chained record of the
 * protocol, the imported records, every screening decision (with reviewer and
 * stage), adjudications, and RoB/GRADE assessments.
 *
 * Nothing is ever edited in place: a revised protocol or a corrected decision is
 * a new line, so the review can be audited end to end. The audit chain uses the
 * REP core's hash-chain helpers.
 *
 * @module prisma-review-ledger/ledger
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, createAuditEvent, sha256Hex, stableId, verifyAuditChain } from './evidence-store-core/index.mjs';
/** Read a JSON file, or undefined when absent. */
async function readJson(file) {
    try {
        return JSON.parse(await readFile(file, 'utf8'));
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return undefined;
        throw new Error(`cannot read ${file}: ${error.message}`);
    }
}
/** Read one JSONL journal. */
async function readJsonl(file) {
    try {
        const text = await readFile(file, 'utf8');
        return text
            .split('\n')
            .filter(line => line.trim() !== '')
            .map(line => JSON.parse(line));
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw new Error(`cannot read ${file}: ${error.message}`);
    }
}
/** The ledger. */
export class SrLedger {
    root;
    #now;
    constructor(options) {
        this.root = path.resolve(options.root);
        this.#now = options.now ?? (() => new Date());
    }
    /** Current ISO timestamp. */
    iso() {
        return this.#now().toISOString();
    }
    /** File paths. */
    get paths() {
        return {
            review: path.join(this.root, 'review.json'),
            reviewHistory: path.join(this.root, 'review-history.jsonl'),
            records: path.join(this.root, 'records.jsonl'),
            decisions: path.join(this.root, 'decisions.jsonl'),
            assessments: path.join(this.root, 'assessments.jsonl'),
            audit: path.join(this.root, 'audit.jsonl'),
            exports: path.join(this.root, 'exports'),
        };
    }
    /** Ensure the directory skeleton exists. */
    async ensure() {
        await mkdir(this.root, { recursive: true });
        await mkdir(this.paths.exports, { recursive: true });
    }
    /** Read the protocol. */
    async review() {
        return readJson(this.paths.review);
    }
    /** Read imported records. */
    async records() {
        return readJsonl(this.paths.records);
    }
    /** Read decisions. */
    async decisions() {
        return readJsonl(this.paths.decisions);
    }
    /** Read assessments. */
    async assessments() {
        return readJsonl(this.paths.assessments);
    }
    /** Read the hash-chained protocol history. */
    async reviewHistory() {
        return readJsonl(this.paths.reviewHistory);
    }
    /** Read the audit chain. */
    async audit() {
        return readJsonl(this.paths.audit);
    }
    /** Append one hash-chained audit event. */
    async #audit(type, payload) {
        await this.ensure();
        const events = await this.audit();
        const previous = events.at(-1);
        const event = createAuditEvent({
            eventId: `evt-${String(events.length + 1).padStart(6, '0')}`,
            at: this.iso(),
            actor: 'human',
            type,
            payload,
            ...(previous === undefined ? {} : { prevHash: previous.hash }),
        }, () => this.#now());
        await appendFile(this.paths.audit, `${JSON.stringify(event)}\n`, 'utf8');
    }
    /** Append one decision line. */
    async appendDecision(line) {
        await this.ensure();
        await appendFile(this.paths.decisions, `${JSON.stringify(line)}\n`, 'utf8');
        await this.#audit('sr.decision', {
            lineHash: sha256Hex(JSON.stringify(line)),
            recordId: line.recordId,
            reviewer: line.reviewer,
            stage: line.stage,
            decision: line.decision,
            role: line.role,
            ...(line.reason === undefined ? {} : { reason: line.reason }),
        });
    }
    /** Append one assessment line. */
    async appendAssessment(line) {
        await this.ensure();
        await appendFile(this.paths.assessments, `${JSON.stringify(line)}\n`, 'utf8');
        await this.#audit('sr.assessment', {
            lineHash: sha256Hex(JSON.stringify(line)),
            recordId: line.recordId,
            tool: line.tool,
            domain: line.domain,
            judgement: line.judgement,
            reviewer: line.reviewer,
        });
    }
    /**
     * Write the protocol (new revision).
     * @param spec - the full protocol.
     */
    async writeReview(spec) {
        await this.ensure();
        // Preserve the full protocol revision before making it current: the audit
        // event only carries identity, so review-history.jsonl is what lets a
        // reviewer reconstruct the criteria a decision was made under.
        const history = await this.reviewHistory();
        const prevHash = history.at(-1)?.hash ?? null;
        const hash = sha256Hex(canonicalJson({ spec, prevHash }));
        await appendFile(this.paths.reviewHistory, `${JSON.stringify({ spec, prevHash, hash })}\n`, 'utf8');
        await writeFile(this.paths.review, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
        await this.#audit('sr.protocol', { reviewId: spec.reviewId, revision: spec.revision, title: spec.title });
    }
    /** Append imported records (deduplicated by recordId). */
    async appendRecords(records) {
        await this.ensure();
        const existing = new Set((await this.records()).map(record => record.recordId));
        let added = 0;
        let skipped = 0;
        const addedRecords = [];
        for (const record of records) {
            if (existing.has(record.recordId)) {
                skipped += 1;
                continue;
            }
            await appendFile(this.paths.records, `${JSON.stringify(record)}\n`, 'utf8');
            addedRecords.push({ recordId: record.recordId, hash: sha256Hex(JSON.stringify(record)) });
            existing.add(record.recordId);
            added += 1;
        }
        if (added > 0)
            await this.#audit('sr.records', { added, skipped, records: addedRecords });
        return { added, skipped };
    }
    /** Fold decisions into per-record/per-stage screening states. */
    static foldStates(decisions) {
        const byKey = new Map();
        for (const decision of decisions) {
            const key = `${decision.recordId}\u0000${decision.stage}`;
            const list = byKey.get(key) ?? [];
            list.push(decision);
            byKey.set(key, list);
        }
        const states = [];
        for (const [key, lines] of byKey) {
            const [recordId, stage] = key.split('\u0000');
            const byReviewer = {};
            let adjudication;
            for (const line of lines) {
                if (line.role === 'adjudicator')
                    adjudication = line;
                else
                    byReviewer[line.reviewer] = line;
            }
            const reviewers = Object.values(byReviewer);
            const decisions = new Set(reviewers.map(line => line.decision));
            const conflict = adjudication === undefined && reviewers.length > 1 && decisions.size > 1;
            const final = adjudication?.decision ?? (conflict ? undefined : reviewers[0]?.decision);
            states.push({ recordId, stage, byReviewer, ...(adjudication === undefined ? {} : { adjudication }), ...(final === undefined ? {} : { final }), conflict });
        }
        return states;
    }
    /**
     * Verify the audit chain and return the events.
     * @returns the issues (empty when intact) and the event count.
     */
    async integrity() {
        const events = await this.audit();
        const issues = verifyAuditChain(events).map(issue => `${issue.code} at ${issue.index}: ${issue.message}`);
        let expectedPrev = null;
        const history = await this.reviewHistory();
        for (const [index, line] of history.entries()) {
            if (line.prevHash !== expectedPrev)
                issues.push(`review-history at ${index}: prevHash does not chain (expected ${String(expectedPrev)}, got ${String(line.prevHash)})`);
            const hash = sha256Hex(canonicalJson({ spec: line.spec, prevHash: line.prevHash }));
            if (hash !== line.hash)
                issues.push(`review-history at ${index}: hash mismatch (revision ${line.spec.revision})`);
            expectedPrev = line.hash;
        }
        const currentReview = await this.review();
        const latestHistory = history.at(-1);
        if (currentReview === undefined) {
            if (latestHistory !== undefined)
                issues.push('current review.json is missing while review-history records revisions');
        }
        else if (latestHistory === undefined) {
            issues.push('review.json exists without a review-history entry');
        }
        else if (sha256Hex(canonicalJson(currentReview)) !== sha256Hex(canonicalJson(latestHistory.spec))) {
            issues.push('current review.json does not match the latest review-history protocol revision');
        }
        const rawLines = async (file) => {
            try {
                return (await readFile(file, 'utf8')).split('\n').filter(line => line.trim() !== '');
            }
            catch (error) {
                if (error.code === 'ENOENT')
                    return [];
                throw error;
            }
        };
        const checkJournal = async (file, eventType, fields, label) => {
            const lines = await rawLines(file);
            const journalEvents = events.filter(event => event.type === eventType);
            if (lines.length !== journalEvents.length) {
                issues.push(`${label} has ${lines.length} line(s) but the audit chain records ${journalEvents.length} event(s)`);
            }
            const count = Math.min(lines.length, journalEvents.length);
            for (let index = 0; index < count; index += 1) {
                const raw = lines[index];
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                }
                catch {
                    issues.push(`${label} at ${index}: invalid JSON`);
                    continue;
                }
                const payload = (journalEvents[index].payload ?? {});
                if (typeof payload['lineHash'] === 'string') {
                    if (payload['lineHash'] !== sha256Hex(raw)) {
                        issues.push(`${label} at ${index}: line hash does not match the audit chain`);
                    }
                }
                else {
                    for (const field of fields) {
                        if (JSON.stringify(parsed[field]) !== JSON.stringify(payload[field])) {
                            issues.push(`${label} at ${index}: field ${field} does not match the audit chain`);
                        }
                    }
                }
            }
        };
        await checkJournal(this.paths.decisions, 'sr.decision', ['recordId', 'reviewer', 'stage', 'decision', 'role', 'reason'], 'decisions.jsonl');
        await checkJournal(this.paths.assessments, 'sr.assessment', ['recordId', 'tool', 'domain', 'judgement', 'reviewer'], 'assessments.jsonl');
        const recordLines = await rawLines(this.paths.records);
        const recordHashes = new Map();
        for (const event of events) {
            if (event.type !== 'sr.records')
                continue;
            const payload = (event.payload ?? {});
            for (const entry of payload.records ?? []) {
                if (typeof entry.recordId === 'string' && typeof entry.hash === 'string')
                    recordHashes.set(entry.recordId, entry.hash);
            }
        }
        for (let index = 0; index < recordLines.length; index += 1) {
            const raw = recordLines[index];
            let record;
            try {
                record = JSON.parse(raw);
            }
            catch {
                issues.push(`records.jsonl at ${index}: invalid JSON`);
                continue;
            }
            const id = typeof record.recordId === 'string' ? record.recordId : undefined;
            const expected = id === undefined ? undefined : recordHashes.get(id);
            if (expected === undefined) {
                issues.push(`records.jsonl at ${index}: record is not covered by the audit chain`);
            }
            else if (expected !== sha256Hex(raw)) {
                issues.push(`records.jsonl at ${index}: record hash does not match the audit chain`);
            }
        }
        return { ok: issues.length === 0, issues, events: events.length };
    }
    /** Build a stable record id from identifiers/title. */
    static recordIdOf(input) {
        if (input.doi !== undefined)
            return stableId('sr', ['doi', input.doi.toLowerCase()]);
        if (input.pmid !== undefined)
            return stableId('sr', ['pmid', input.pmid]);
        if (input.arxiv !== undefined)
            return stableId('sr', ['arxiv', input.arxiv.toLowerCase()]);
        return stableId('sr', ['title', input.title.trim().toLowerCase()]);
    }
}
