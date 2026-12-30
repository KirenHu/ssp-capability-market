/**
 * Netlist derivation: the sheet's geometry turned into electrical nets.
 *
 * Connectivity follows the rules a schematic editor uses:
 *
 * - a wire connects its two ends;
 * - a wire end or a junction that lands on the *interior* of another wire taps
 *   into it, so T joints connect without an extra junction;
 * - two wires crossing in their interiors do **not** connect unless a junction
 *   sits on the crossing point;
 * - a pin or label connects when it lands on a wire end, on a junction, or on
 *   another pin at the same point. A pin stranded in the middle of a wire is
 *   not silently connected: it is reported, because that is almost never what
 *   the author meant.
 *
 * @module protean/engine/nets
 */
import { isOnSegmentInterior, pointKey } from "./geometry.js";
import { listPins } from "./design.js";
import { getSymbol } from "./symbols.js";
import { compareNatural } from "./util.js";
/** Minimal union-find over point keys. */
function createUnionFind() {
    const parent = new Map();
    const find = (key) => {
        let root = key;
        let entry = parent.get(root);
        if (entry === undefined) {
            parent.set(key, key);
            return key;
        }
        while (entry !== root) {
            root = entry;
            entry = parent.get(root);
            if (entry === undefined) {
                parent.set(root, root);
                return root;
            }
        }
        // Path compression keeps repeated lookups flat.
        let cursor = key;
        while (parent.get(cursor) !== undefined && parent.get(cursor) !== root) {
            const next = parent.get(cursor);
            parent.set(cursor, root);
            cursor = next;
        }
        return root;
    };
    const union = (a, b) => {
        const rootA = find(a);
        const rootB = find(b);
        if (rootA !== rootB)
            parent.set(rootA, rootB);
    };
    return { find, union };
}
/** Intersection point of a vertical and a horizontal segment, when interior. */
function perpendicularCrossing(vertical, horizontal) {
    const x = vertical.a.x;
    const y = horizontal.a.y;
    const betweenX = (value, a, b) => value > Math.min(a.x, b.x) && value < Math.max(a.x, b.x);
    const betweenY = (value, a, b) => value > Math.min(a.y, b.y) && value < Math.max(a.y, b.y);
    if (!betweenY(y, vertical.a, vertical.b))
        return null;
    if (!betweenX(x, horizontal.a, horizontal.b))
        return null;
    return { x, y };
}
/**
 * Derive the nets of a design.
 *
 * The result is deterministic: net order, pin order inside a net, and the
 * generated names all depend only on the document contents.
 */
export function deriveNetlist(design) {
    const { find, union } = createUnionFind();
    const pointOf = new Map();
    const diagnostics = [];
    const register = (point) => {
        const key = pointKey(point);
        if (!pointOf.has(key))
            pointOf.set(key, { x: point.x, y: point.y });
        return key;
    };
    for (const wire of design.wires) {
        register(wire.a);
        register(wire.b);
        union(pointKey(wire.a), pointKey(wire.b));
    }
    const junctionKeys = new Set();
    for (const junction of design.junctions) {
        const key = register(junction);
        junctionKeys.add(key);
    }
    // Tap nodes: wire ends and junctions both connect into a wire interior.
    const tapKeys = new Set(junctionKeys);
    for (const wire of design.wires) {
        tapKeys.add(pointKey(wire.a));
        tapKeys.add(pointKey(wire.b));
    }
    for (const key of tapKeys) {
        const point = pointOf.get(key);
        if (!point)
            continue;
        for (const wire of design.wires) {
            if (isOnSegmentInterior(point, wire.a, wire.b))
                union(key, pointKey(wire.a));
        }
    }
    const resolvedPins = listPins(design);
    const partByRef = new Map(design.parts.map((part) => [part.ref, part]));
    for (const pin of resolvedPins)
        register(pin.at);
    for (const label of design.labels)
        register(label.at);
    const groups = new Map();
    const groupFor = (key) => {
        const root = find(key);
        let group = groups.get(root);
        if (!group) {
            group = { keys: new Set(), pins: [], labels: [], wireIds: [], powerNames: [] };
            groups.set(root, group);
        }
        group.keys.add(key);
        return group;
    };
    for (const wire of design.wires) {
        groupFor(pointKey(wire.a)).wireIds.push(wire.id);
    }
    for (const pin of resolvedPins) {
        const group = groupFor(pointKey(pin.at));
        group.pins.push(pin);
        const part = partByRef.get(pin.ref);
        if (!part)
            continue;
        const symbol = getSymbol(part.symbol);
        if (symbol.power)
            group.powerNames.push(symbol.power);
    }
    for (const label of design.labels) {
        const group = groupFor(pointKey(label.at));
        group.labels.push(label.net);
    }
    // A pin stranded in a wire's interior is reported instead of connected.
    for (const pin of resolvedPins) {
        const touchEnd = design.wires.some((wire) => pointKey(wire.a) === pointKey(pin.at) || pointKey(wire.b) === pointKey(pin.at));
        if (touchEnd)
            continue;
        if (junctionKeys.has(pointKey(pin.at)))
            continue;
        const host = design.wires.find((wire) => isOnSegmentInterior(pin.at, wire.a, wire.b));
        if (host) {
            diagnostics.push({
                code: 'pin-in-wire-without-junction',
                message: `${pin.ref} pin ${pin.pin} sits in the middle of wire ${host.id} with no junction, so it is not connected`,
                at: pin.at,
                ref: pin.ref,
                pin: pin.pin,
                wires: [host.id],
            });
        }
    }
    for (const label of design.labels) {
        const touchEnd = design.wires.some((wire) => pointKey(wire.a) === pointKey(label.at) || pointKey(wire.b) === pointKey(label.at));
        if (touchEnd)
            continue;
        if (junctionKeys.has(pointKey(label.at)))
            continue;
        const host = design.wires.find((wire) => isOnSegmentInterior(label.at, wire.a, wire.b));
        if (host) {
            diagnostics.push({
                code: 'label-in-wire-without-junction',
                message: `label ${label.net} sits in the middle of wire ${host.id} with no junction, so it names nothing`,
                at: label.at,
                wires: [host.id],
            });
        }
    }
    for (let i = 0; i < design.wires.length; i += 1) {
        for (let j = i + 1; j < design.wires.length; j += 1) {
            const first = design.wires[i];
            const second = design.wires[j];
            const firstVertical = first.a.x === first.b.x;
            const secondVertical = second.a.x === second.b.x;
            if (firstVertical === secondVertical)
                continue;
            const crossing = firstVertical
                ? perpendicularCrossing(first, second)
                : perpendicularCrossing(second, first);
            if (!crossing)
                continue;
            if (junctionKeys.has(pointKey(crossing)))
                continue;
            diagnostics.push({
                code: 'crossing-wires-without-junction',
                message: `wires ${first.id} and ${second.id} cross at ${crossing.x},${crossing.y} with no junction, so they stay separate nets`,
                at: crossing,
                wires: [first.id, second.id],
            });
        }
    }
    // A group is a real net when something other than a lone pin is on it.
    const isRealNet = (group) => !(group.pins.length <= 1 && group.wireIds.length === 0 && group.labels.length === 0);
    const anchorOf = (group) => {
        let best;
        for (const key of group.keys) {
            const point = pointOf.get(key);
            if (!point)
                continue;
            if (!best || point.y < best.y || (point.y === best.y && point.x < best.x))
                best = point;
        }
        return best ?? { x: 0, y: 0 };
    };
    const realGroups = [...groups.values()].filter(isRealNet);
    const named = new Map();
    const autoGroups = [];
    for (const group of realGroups) {
        const labelNames = [...new Set(group.labels)].sort();
        if (labelNames.length > 1) {
            diagnostics.push({
                code: 'conflicting-labels',
                message: `one net carries several labels: ${labelNames.join(', ')}`,
                at: anchorOf(group),
            });
        }
        const powerNames = [...new Set(group.powerNames)].sort();
        if (powerNames.length > 1) {
            diagnostics.push({
                code: 'conflicting-power',
                message: `one net carries several power names: ${powerNames.join(', ')}`,
                at: anchorOf(group),
            });
        }
        if (labelNames.length >= 1) {
            named.set(group, labelNames[0]);
        }
        else if (powerNames.length >= 1) {
            named.set(group, powerNames[0]);
        }
        else {
            autoGroups.push(group);
        }
    }
    autoGroups.sort((a, b) => {
        const first = anchorOf(a);
        const second = anchorOf(b);
        return first.y - second.y || first.x - second.x;
    });
    autoGroups.forEach((group, index) => {
        named.set(group, `N$${index + 1}`);
    });
    const nets = realGroups.map((group) => {
        const name = named.get(group);
        const labelNames = [...new Set(group.labels)].sort();
        const powerNames = [...new Set(group.powerNames)].sort();
        const pins = group.pins
            .map((pin) => ({
            ref: pin.ref,
            pin: pin.pin,
            name: pin.name,
            kind: pin.kind,
            at: pin.at,
        }))
            .sort((a, b) => compareNatural(a.ref, b.ref) || compareNatural(a.pin, b.pin));
        return {
            name,
            auto: !labelNames.length && !powerNames.length,
            power: powerNames.length ? powerNames[0] : null,
            labels: labelNames,
            pins,
            wires: [...new Set(group.wireIds)].sort((a, b) => compareNatural(a, b)),
            anchor: anchorOf(group),
        };
    });
    nets.sort((a, b) => compareNatural(a.name, b.name));
    const netNameByKey = new Map();
    for (const group of realGroups) {
        const name = named.get(group);
        for (const key of group.keys)
            netNameByKey.set(key, name);
    }
    const pins = resolvedPins
        .map((pin) => ({
        ref: pin.ref,
        pin: pin.pin,
        name: pin.name,
        kind: pin.kind,
        at: pin.at,
        net: netNameByKey.get(pointKey(pin.at)) ?? null,
    }))
        .sort((a, b) => compareNatural(a.ref, b.ref) || compareNatural(a.pin, b.pin));
    return { nets, pins, diagnostics };
}
/** Look up a net by name. */
export function findNet(netlist, name) {
    return netlist.nets.find((net) => net.name === name);
}
/** Every pin on a named net. */
export function netPins(netlist, name) {
    return findNet(netlist, name)?.pins ?? [];
}
/** The net a given pin landed on, or `null`. */
export function netOfPin(netlist, ref, pin) {
    const match = netlist.pins.find((entry) => entry.ref === ref && entry.pin === String(pin));
    return match ? match.net : null;
}
