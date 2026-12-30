/**
 * Extraction vocabulary shared by every backend.
 *
 * All offsets index into `ExtractedDoc.text` — the exact text that is stored as
 * the `text/plain` snapshot. That is what makes an anchor re-checkable: the
 * snapshot bytes are immutable and the offsets point into them.
 *
 * @module doc-evidence-anchor/extract/types
 */
/** A parse failure with a stable code. */
export class DocParseError extends Error {
    /** The stable code. */
    code;
    constructor(code, message) {
        super(message);
        this.name = 'DocParseError';
        this.code = code;
    }
}
