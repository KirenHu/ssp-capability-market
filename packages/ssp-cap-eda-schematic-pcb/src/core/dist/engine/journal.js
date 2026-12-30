/**
 * Undo and redo over whole documents.
 *
 * The journal keeps snapshots rather than inverse operations. A document is
 * small, edits are rare, and a snapshot cannot drift out of sync with the
 * document the way a hand-written inverse can.
 *
 * The journal is generic over the document it guards. A schematic is the
 * default (`Journal<Design>`), and every existing caller keeps that shorthand,
 * but a caller may journal any cloneable value by passing its own `clone`.
 *
 * @module protean/engine/journal
 */
/** Default history depth, in steps including the current document. */
const DEFAULT_JOURNAL_LIMIT = 100;
/** Normalize a caller-supplied limit into a usable history depth. */
function resolveLimit(value) {
    const numeric = Number(value ?? DEFAULT_JOURNAL_LIMIT);
    if (!Number.isFinite(numeric))
        return DEFAULT_JOURNAL_LIMIT;
    return Math.max(1, Math.trunc(numeric));
}
/**
 * Create a journal around an initial document.
 *
 * The document is copied on the way in, and again on the way into history, so
 * neither the caller's object nor the object handed to an edit can rewrite a
 * snapshot that is already stored.
 *
 * @param initial the starting document, copied so the caller keeps ownership
 * @param options history depth and the clone used for isolation
 */
export function createJournal(initial, options = {}) {
    const limit = resolveLimit(options.limit);
    const clone = options.clone ?? ((value) => structuredClone(value));
    let snapshots = [clone(initial)];
    let labels = [];
    let cursor = 0;
    const current = () => {
        const snapshot = snapshots[cursor];
        if (snapshot === undefined)
            throw new Error('journal lost its current document');
        return snapshot;
    };
    /**
     * Keep at most `limit` snapshots. Each label describes the transition into
     * the snapshot above it, so dropping `overflow` snapshots drops the same
     * number of leading labels: the label of the oldest surviving transition.
     */
    const trim = () => {
        if (snapshots.length <= limit)
            return;
        const overflow = snapshots.length - limit;
        snapshots = snapshots.slice(overflow);
        labels = labels.slice(overflow);
        cursor = Math.max(0, cursor - overflow);
    };
    return {
        current,
        apply(label, edit) {
            const base = current();
            // The edit works on its own copy: mutating it must not touch history.
            const result = edit(clone(base));
            // Drop the redo tail: a new edit forks the history.
            snapshots = snapshots.slice(0, cursor + 1);
            labels = labels.slice(0, cursor);
            snapshots.push(clone(result));
            labels.push(String(label));
            cursor = snapshots.length - 1;
            trim();
            return current();
        },
        undo() {
            if (cursor === 0)
                return false;
            cursor -= 1;
            return true;
        },
        redo() {
            if (cursor >= snapshots.length - 1)
                return false;
            cursor += 1;
            return true;
        },
        canUndo() {
            return cursor > 0;
        },
        canRedo() {
            return cursor < snapshots.length - 1;
        },
        labels() {
            return [...labels];
        },
        nextUndoLabel() {
            return cursor > 0 ? (labels[cursor - 1] ?? null) : null;
        },
        reset(document) {
            snapshots = [clone(document)];
            labels = [];
            cursor = 0;
        },
    };
}
