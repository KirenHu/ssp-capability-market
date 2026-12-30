export const UNPARSEABLE_PAGE_MARKER = '[需OCR/人工核查]';
/**
 * Keeps GROBID / MinerU / PyMuPDF strictly as optional external providers.
 * When a scanned or empty page cannot be extracted, emits an explicit
 * `[需OCR/人工核查]` gap marker rather than silently dropping the page.
 */
export function evaluatePageExtraction(input) {
    const provider = input.provider ?? 'none';
    const minChars = input.minMeaningfulChars ?? 16;
    const trimmed = String(input.extractedText || '').trim();
    if (trimmed.length < minChars) {
        return {
            pageNumber: input.pageNumber,
            text: UNPARSEABLE_PAGE_MARKER,
            provider,
            needsOcr: true,
            marker: UNPARSEABLE_PAGE_MARKER,
        };
    }
    return {
        pageNumber: input.pageNumber,
        text: trimmed,
        provider,
        needsOcr: false,
    };
}
