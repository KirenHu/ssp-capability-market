/**
 * Machine-readable design digest.
 *
 * A review report is prose; a digest is the same sheet reduced to numbers an
 * agent can reason and compare over: how much of each kind of part there is,
 * how many nets exist, which nets dominate the fanout, where power flows, and
 * how many pins are stranded. It is deliberately shallow: a caller that needs
 * the detail reads the netlist, and a caller that needs advice calls
 * `reviewDesign`.
 *
 * Every list is sorted by a document-only key, so the same design always
 * serializes to the same digest.
 *
 * @module protean/engine/analysis/digest
 */
import { deriveNetlist } from "../nets.js";
import { getSymbol } from "../symbols.js";
import { compareNatural } from "../util.js";
/** Version written into every digest. */
export const DIGEST_VERSION = 1;
/** How many nets a digest lists by fanout when no explicit limit is given. */
export const DEFAULT_MAJOR_NET_LIMIT = 10;
function toDigestNet(net) {
    return {
        name: net.name,
        fanout: net.pins.length,
        auto: net.auto,
        power: net.power !== null,
    };
}
function prefixCounts(design) {
    const counts = new Map();
    for (const part of design.parts) {
        const prefix = getSymbol(part.symbol).prefix;
        counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
    return [...counts.entries()]
        .map(([prefix, count]) => ({ prefix, count }))
        .sort((a, b) => compareNatural(a.prefix, b.prefix));
}
function normalizeLimit(limit) {
    if (limit === undefined)
        return DEFAULT_MAJOR_NET_LIMIT;
    const value = Number(limit);
    if (!Number.isFinite(value) || value < 0) {
        throw new RangeError(`majorNetLimit must be a non-negative number, got ${String(limit)}`);
    }
    return Math.floor(value);
}
/**
 * Build the machine-readable digest of a design.
 *
 * @param design the document to digest
 * @param options `majorNetLimit`, the size of the `majorNets` list
 * @returns counts, ranked nets, power nets and isolated pins
 * @throws when the document references an unknown symbol
 */
export function digestDesign(design, options = {}) {
    const netlist = deriveNetlist(design);
    const limit = normalizeLimit(options.majorNetLimit);
    const nets = netlist.nets.map(toDigestNet);
    const majorNets = [...nets]
        .sort((a, b) => b.fanout - a.fanout || compareNatural(a.name, b.name))
        .slice(0, limit);
    const powerNets = nets
        .filter((net) => net.power)
        .sort((a, b) => compareNatural(a.name, b.name));
    let maxFanout = 0;
    for (const net of nets) {
        if (net.fanout > maxFanout)
            maxFanout = net.fanout;
    }
    return {
        version: DIGEST_VERSION,
        parts: design.parts.length,
        pins: netlist.pins.length,
        wires: design.wires.length,
        junctions: design.junctions.length,
        labels: design.labels.length,
        nets: netlist.nets.length,
        byPrefix: prefixCounts(design),
        majorNets,
        powerNets,
        maxFanout,
        isolatedPins: netlist.pins.filter((pin) => pin.net === null).length,
    };
}
