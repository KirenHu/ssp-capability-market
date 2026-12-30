/**
 * The PCB document: a second, independent design document next to the
 * schematic. A footprint stores its pads as offsets from the footprint origin,
 * mirroring how the schematic stores pins relative to a placed part, so moving
 * a footprint moves its copper without rewriting every pad.
 *
 * Every coordinate is an integer tick of 0.01 inch. As with the schematic the
 * document is plain data: edits return new values and canonical serialization
 * makes equal documents byte-identical.
 *
 * @module protean/engine/pcb/document
 */
import { normalizePoint } from "../geometry.js";
import { DesignError, compareNatural } from "../util.js";
/** Format version written into every PCB document. */
export const PCB_VERSION = 1;
/** Default board in ticks: 10 by 8 inch. */
export const DEFAULT_PCB_BOARD = Object.freeze({
    width: 1000,
    height: 800,
});
/** Copper layers a two-sided board supports. */
export const PCB_LAYERS = Object.freeze(['top', 'bottom']);
/** Pad copper shapes the design rule check and the renderer understand. */
export const PAD_SHAPES = Object.freeze(['rect', 'circle']);
/** Create an empty PCB document. */
export function createPcb(options = {}) {
    const board = { ...DEFAULT_PCB_BOARD, ...(options.board ?? {}) };
    for (const key of ['width', 'height']) {
        if (typeof board[key] !== 'number' || !Number.isFinite(board[key]) || Math.round(board[key]) <= 0) {
            throw new DesignError(`board.${key} must be a positive number of ticks after rounding`);
        }
        board[key] = Math.round(board[key]);
    }
    return {
        version: PCB_VERSION,
        board,
        footprints: [],
        tracks: [],
        vias: [],
    };
}
/**
 * Deep copy a PCB document. Structured clone keeps documents disposable
 * between edits without sharing arrays.
 */
export function clonePcb(pcb) {
    return structuredClone(pcb);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isLayer(value) {
    return value === 'top' || value === 'bottom';
}
function isPadShape(value) {
    return value === 'rect' || value === 'circle';
}
/** Resolve one pad of a footprint to its absolute board position. */
export function placePad(footprint, pad) {
    const origin = normalizePoint(footprint.at);
    const offset = normalizePoint(pad.at);
    return { x: origin.x + offset.x, y: origin.y + offset.y };
}
/**
 * Resolve one footprint pad to board coordinates. The pad's net is copied
 * through, so callers that reason about copper ownership see it.
 */
export function resolvePad(footprint, pad) {
    return {
        ref: footprint.ref,
        id: pad.id,
        at: placePad(footprint, pad),
        size: { ...pad.size },
        layer: pad.layer,
        shape: pad.shape,
        // Optional fields are copied only when the pad declares them, so resolving
        // a legacy surface-mount pad never invents a hole.
        ...(pad.throughHole === undefined ? {} : { throughHole: pad.throughHole }),
        ...(pad.drill === undefined ? {} : { drill: pad.drill }),
        ...(pad.net === undefined ? {} : { net: pad.net }),
    };
}
/** Every pad of every footprint, resolved to board coordinates. */
export function listPads(pcb) {
    const pads = [];
    for (const footprint of pcb.footprints) {
        for (const pad of footprint.pads) {
            pads.push(resolvePad(footprint, pad));
        }
    }
    return pads;
}
/**
 * Structural validation. Copper clearance, connectivity and board fit are not
 * checked here; see the design rule check for that.
 */
export function validatePcb(input) {
    const problems = [];
    const report = (path, message) => {
        problems.push({ path, message });
    };
    if (!isRecord(input)) {
        return { ok: false, problems: [{ path: '', message: 'pcb must be an object' }] };
    }
    const pcb = input;
    if (pcb.version !== PCB_VERSION) {
        report('version', `expected ${PCB_VERSION}, got ${JSON.stringify(pcb.version)}`);
    }
    if (!isRecord(pcb.board)) {
        report('board', 'missing board size');
    }
    else {
        for (const key of ['width', 'height']) {
            const value = pcb.board[key];
            if (typeof value !== 'number' || !Number.isFinite(value) || Math.round(value) <= 0) {
                report(`board.${key}`, 'must be a positive number of ticks');
            }
        }
    }
    if (!Array.isArray(pcb.footprints)) {
        report('footprints', 'must be an array');
    }
    else {
        const seenRefs = new Set();
        pcb.footprints.forEach((entry, index) => {
            const path = `footprints[${index}]`;
            if (!isRecord(entry)) {
                report(path, 'must be an object');
                return;
            }
            const ref = entry.ref;
            if (typeof ref !== 'string' || ref.length === 0) {
                report(`${path}.ref`, 'must be a non-empty string');
            }
            else if (seenRefs.has(ref)) {
                report(`${path}.ref`, `duplicate reference ${ref}`);
            }
            else {
                seenRefs.add(ref);
            }
            try {
                normalizePoint(entry.at);
            }
            catch (error) {
                report(`${path}.at`, error.message);
            }
            if (!Array.isArray(entry.pads)) {
                report(`${path}.pads`, 'must be an array');
                return;
            }
            const seenPads = new Set();
            entry.pads.forEach((pad, padIndex) => {
                const padPath = `${path}.pads[${padIndex}]`;
                if (!isRecord(pad)) {
                    report(padPath, 'must be an object');
                    return;
                }
                const id = pad.id;
                if (typeof id !== 'string' || id.length === 0) {
                    report(`${padPath}.id`, 'must be a non-empty string');
                }
                else if (seenPads.has(id)) {
                    report(`${padPath}.id`, `duplicate pad id ${id}`);
                }
                else {
                    seenPads.add(id);
                }
                try {
                    normalizePoint(pad.at);
                }
                catch (error) {
                    report(`${padPath}.at`, error.message);
                }
                const size = pad.size;
                if (!isRecord(size)) {
                    report(`${padPath}.size`, 'missing pad size');
                }
                else {
                    for (const key of ['w', 'h']) {
                        const value = size[key];
                        if (typeof value !== 'number' || !Number.isFinite(value) || Math.round(value) <= 0) {
                            report(`${padPath}.size.${key}`, 'must be a positive number of ticks');
                        }
                    }
                }
                if (!isLayer(pad.layer)) {
                    report(`${padPath}.layer`, 'must be "top" or "bottom"');
                }
                if (!isPadShape(pad.shape)) {
                    report(`${padPath}.shape`, 'must be "rect" or "circle"');
                }
                const net = pad.net;
                if (net !== undefined && (typeof net !== 'string' || net.length === 0)) {
                    report(`${padPath}.net`, 'must be a non-empty string when present');
                }
                const throughHole = pad.throughHole;
                if (throughHole !== undefined && typeof throughHole !== 'boolean') {
                    report(`${padPath}.throughHole`, 'must be a boolean when present');
                }
                const drill = pad.drill;
                if (drill !== undefined && (typeof drill !== 'number' || !Number.isFinite(drill) || Math.round(drill) <= 0)) {
                    report(`${padPath}.drill`, 'must be a positive number of ticks when present');
                }
            });
        });
    }
    if (!Array.isArray(pcb.tracks)) {
        report('tracks', 'must be an array');
    }
    else {
        const seenTracks = new Set();
        pcb.tracks.forEach((entry, index) => {
            const path = `tracks[${index}]`;
            if (!isRecord(entry)) {
                report(path, 'must be an object');
                return;
            }
            const id = entry.id;
            if (typeof id !== 'string' || id.length === 0) {
                report(`${path}.id`, 'must be a non-empty string');
            }
            else if (seenTracks.has(id)) {
                report(`${path}.id`, `duplicate track id ${id}`);
            }
            else {
                seenTracks.add(id);
            }
            if (!isLayer(entry.layer)) {
                report(`${path}.layer`, 'must be "top" or "bottom"');
            }
            let a;
            let b;
            try {
                a = normalizePoint(entry.a);
                b = normalizePoint(entry.b);
            }
            catch (error) {
                report(`${path}.a`, error.message);
                return;
            }
            if (a.x === b.x && a.y === b.y) {
                report(path, 'track must be a non-zero segment');
            }
            const width = entry.width;
            if (typeof width !== 'number' || !Number.isFinite(width) || Math.round(width) <= 0) {
                report(`${path}.width`, 'must be a positive number of ticks');
            }
            const net = entry.net;
            if (net !== undefined && (typeof net !== 'string' || net.length === 0)) {
                report(`${path}.net`, 'must be a non-empty string when present');
            }
        });
    }
    if (!Array.isArray(pcb.vias)) {
        report('vias', 'must be an array');
    }
    else {
        pcb.vias.forEach((entry, index) => {
            const path = `vias[${index}]`;
            if (!isRecord(entry)) {
                report(path, 'must be an object');
                return;
            }
            try {
                normalizePoint(entry.at);
            }
            catch (error) {
                report(`${path}.at`, error.message);
            }
            for (const key of ['drill', 'pad']) {
                const value = entry[key];
                if (typeof value !== 'number' || !Number.isFinite(value) || Math.round(value) <= 0) {
                    report(`${path}.${key}`, 'must be a positive number of ticks');
                }
            }
            if (entry.from !== 'top' || entry.to !== 'bottom') {
                report(path, 'via must connect top to bottom');
            }
            const net = entry.net;
            if (net !== undefined && (typeof net !== 'string' || net.length === 0)) {
                report(`${path}.net`, 'must be a non-empty string when present');
            }
        });
    }
    return { ok: problems.length === 0, problems };
}
/** Validate and throw one {@link DesignError} describing every problem. */
export function assertPcb(input) {
    const { ok, problems } = validatePcb(input);
    if (!ok) {
        const detail = problems.map((entry) => `${entry.path}: ${entry.message}`).join('; ');
        throw new DesignError(`invalid pcb: ${detail}`);
    }
    return input;
}
/** Round a tick value and avoid `-0`, which would compare oddly in tests. */
function roundTick(value) {
    const rounded = Math.round(Number(value));
    return rounded === 0 ? 0 : rounded;
}
/** Normalize a point and drop `-0`, which `Math.round` can return. */
function cleanPoint(value) {
    const point = normalizePoint(value);
    return {
        x: point.x === 0 ? 0 : point.x,
        y: point.y === 0 ? 0 : point.y,
    };
}
function layerRank(layer) {
    return layer === 'top' ? 0 : 1;
}
/**
 * Produce a copy with normalized values and a deterministic order. Two
 * documents with the same content serialize to the same bytes, which keeps
 * file diffs and agent comparisons meaningful.
 */
export function canonicalizePcb(pcb) {
    const copy = clonePcb(pcb);
    copy.version = PCB_VERSION;
    copy.board = {
        width: roundTick(copy.board?.width),
        height: roundTick(copy.board?.height),
    };
    copy.footprints = copy.footprints
        .map((footprint) => ({
        ref: String(footprint.ref),
        at: cleanPoint(footprint.at),
        pads: footprint.pads
            .map((pad) => ({
            id: String(pad.id),
            at: cleanPoint(pad.at),
            size: { w: roundTick(pad.size.w), h: roundTick(pad.size.h) },
            layer: pad.layer,
            shape: pad.shape,
            // Keep documents that never used a through hole byte-identical to
            // before: the field only appears when the caller supplied it.
            ...(pad.throughHole === undefined ? {} : { throughHole: pad.throughHole }),
            ...(pad.drill === undefined ? {} : { drill: roundTick(pad.drill) }),
            // Keep documents that never used nets byte-identical to before:
            // the field only appears when the caller supplied it.
            ...(pad.net === undefined ? {} : { net: pad.net }),
        }))
            .sort((a, b) => compareNatural(a.id, b.id)),
    }))
        .sort((a, b) => compareNatural(a.ref, b.ref));
    copy.tracks = copy.tracks
        .map((track) => {
        const a = cleanPoint(track.a);
        const b = cleanPoint(track.b);
        const ordered = a.x < b.x || (a.x === b.x && a.y <= b.y) ? [a, b] : [b, a];
        return {
            id: String(track.id),
            layer: track.layer,
            a: ordered[0],
            b: ordered[1],
            width: roundTick(track.width),
            ...(track.net === undefined ? {} : { net: track.net }),
        };
    })
        .sort((a, b) => compareNatural(a.id, b.id) ||
        layerRank(a.layer) - layerRank(b.layer) ||
        a.a.x - b.a.x ||
        a.a.y - b.a.y);
    copy.vias = copy.vias
        .map((via) => ({
        at: cleanPoint(via.at),
        drill: roundTick(via.drill),
        pad: roundTick(via.pad),
        from: 'top',
        to: 'bottom',
        ...(via.net === undefined ? {} : { net: via.net }),
    }))
        .sort((a, b) => a.at.x - b.at.x ||
        a.at.y - b.at.y ||
        a.drill - b.drill ||
        a.pad - b.pad ||
        compareNatural(a.net ?? '', b.net ?? ''));
    return assertPcb(copy);
}
/**
 * Serialize a PCB document for storage. The output ends with a newline so
 * editors and diff tools treat it as a text file.
 */
export function serializePcb(pcb) {
    return `${JSON.stringify(canonicalizePcb(pcb), null, 2)}\n`;
}
/** Parse a PCB document from text or a plain object, validating the structure. */
export function parsePcb(input) {
    let value = input;
    if (typeof input === 'string') {
        try {
            value = JSON.parse(input);
        }
        catch (error) {
            throw new DesignError(`pcb is not valid JSON: ${error.message}`);
        }
    }
    return canonicalizePcb(assertPcb(value));
}
