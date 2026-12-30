/**
 * Version diff for schematic documents.
 *
 * A design is data, so two versions of it can be compared the way source files
 * are: `diffDesigns` takes a before and an after document and reports what was
 * added, removed and changed. It is a pure function of the two documents and
 * returns plain JSON values only (strings, numbers, booleans, arrays and plain
 * objects), so a tool layer can serialize the result directly.
 *
 * Identity, not position, drives the comparison:
 *
 * - parts are matched by reference designator;
 * - pins are matched by `ref` plus pin designator, using the netlist each
 *   document derives;
 * - wires are matched by wire id, junctions by their point.
 *
 * That identity model is what makes a net rename one rename instead of a net
 * added plus a net removed: a before net and an after net carrying the same
 * pins (and wires, when the net has no pins) are the same net under a new
 * name. A pin that lands on another net is reported as a pin move, and a net
 * that splits or merges is reported as such.
 *
 * Positions and values are compared field by field, so moving a part or
 * changing a value never counts as a connectivity change. Free-form
 * `properties` are outside the diff schema: a metadata-only change is not
 * reported.
 *
 * @module protean/engine/diff/design
 */
import { canonicalize } from "../design.js";
import { deriveNetlist } from "../nets.js";
import { compareNatural } from "../util.js";
/** Field order used when two versions of a part are compared. */
const PART_FIELDS = ['symbol', 'at', 'rotation', 'mirror', 'value'];
/** Rank that keeps `nets.changed` grouped by kind and stable in output. */
const NET_CHANGE_ORDER = {
    renamed: 0,
    split: 1,
    merged: 2,
    'pins-moved': 3,
};
/** Stable identity of a pin: a reference designator and a pin designator. */
function pinKeyOf(ref, pin) {
    return JSON.stringify([ref, pin]);
}
function pointKeyOf(point) {
    return `${point.x},${point.y}`;
}
/** Text form of every diffed field of a part. */
function partFieldValues(part) {
    return {
        symbol: part.symbol,
        at: `${part.at.x},${part.at.y}`,
        rotation: String(part.rotation),
        mirror: part.mirror,
        value: part.value,
    };
}
function toNetSummary(net) {
    return {
        name: net.name,
        pins: net.pins.length,
        auto: net.auto,
        power: net.power,
    };
}
function indexNetlist(netlist) {
    const pinNet = new Map();
    const wireNet = new Map();
    netlist.nets.forEach((net, index) => {
        for (const pin of net.pins)
            pinNet.set(pinKeyOf(pin.ref, pin.pin), index);
        for (const id of net.wires)
            wireNet.set(id, index);
    });
    return { netlist, pinNet, wireNet };
}
/**
 * Signature of the elements a net still shares with the other document.
 *
 * Pins decide the signature; a net with no surviving pin falls back to its
 * surviving wire ids, which is enough to recognize a renamed net that carries
 * no pins at all.
 */
function netSignature(net, commonPins, commonWires) {
    const pins = net.pins
        .map((pin) => pinKeyOf(pin.ref, pin.pin))
        .filter((key) => commonPins.has(key))
        .sort();
    if (pins.length > 0)
        return `p:${pins.join('\n')}`;
    const wires = net.wires.filter((id) => commonWires.has(id)).sort();
    return wires.length > 0 ? `w:${wires.join('\n')}` : '';
}
/** Minimal union-find over net indices. */
function createUnionFind(size) {
    const parent = Array.from({ length: size }, (_, index) => index);
    const find = (index) => {
        let root = index;
        while (parent[root] !== root)
            root = parent[root];
        let cursor = index;
        while (parent[cursor] !== cursor) {
            const next = parent[cursor];
            parent[cursor] = root;
            cursor = next;
        }
        return root;
    };
    const union = (a, b) => {
        const rootA = find(a);
        const rootB = find(b);
        if (rootA !== rootB)
            parent[rootA] = rootB;
    };
    return { find, union };
}
function toPinMove(move) {
    return { ref: move.ref, pin: move.pin, before: move.before, after: move.after };
}
function byPinThenRef(a, b) {
    return compareNatural(a.ref, b.ref) || compareNatural(a.pin, b.pin);
}
function byNetName(a, b) {
    return compareNatural(a.name, b.name) || a.pins - b.pins;
}
function byNetChange(a, b) {
    const rank = NET_CHANGE_ORDER[a.kind] - NET_CHANGE_ORDER[b.kind];
    if (rank !== 0)
        return rank;
    const before = compareNatural(a.before[0] ?? '', b.before[0] ?? '');
    if (before !== 0)
        return before;
    const after = compareNatural(a.after[0] ?? '', b.after[0] ?? '');
    if (after !== 0)
        return after;
    if (a.pins.length !== b.pins.length)
        return a.pins.length - b.pins.length;
    const first = a.pins[0];
    const second = b.pins[0];
    if (first && second)
        return compareNatural(`${first.ref}.${first.pin}`, `${second.ref}.${second.pin}`);
    return 0;
}
function diffParts(before, after) {
    const beforeByRef = new Map(before.parts.map((part) => [part.ref, part]));
    const afterByRef = new Map(after.parts.map((part) => [part.ref, part]));
    const added = after.parts
        .filter((part) => !beforeByRef.has(part.ref))
        .map((part) => structuredClone(part));
    const removed = before.parts
        .filter((part) => !afterByRef.has(part.ref))
        .map((part) => structuredClone(part));
    const changed = [];
    for (const part of after.parts) {
        const previous = beforeByRef.get(part.ref);
        if (!previous)
            continue;
        const fieldsBefore = partFieldValues(previous);
        const fieldsAfter = partFieldValues(part);
        const fields = [];
        for (const field of PART_FIELDS) {
            if (fieldsBefore[field] === fieldsAfter[field])
                continue;
            fields.push({ field, before: fieldsBefore[field], after: fieldsAfter[field] });
        }
        if (fields.length > 0)
            changed.push({ ref: part.ref, fields });
    }
    added.sort((a, b) => compareNatural(a.ref, b.ref));
    removed.sort((a, b) => compareNatural(a.ref, b.ref));
    changed.sort((a, b) => compareNatural(a.ref, b.ref));
    return { added, removed, changed };
}
function diffGeometry(before, after) {
    const beforeWireIds = new Set(before.wires.map((wire) => wire.id));
    const afterWireIds = new Set(after.wires.map((wire) => wire.id));
    const beforeJunctions = new Set(before.junctions.map(pointKeyOf));
    const afterJunctions = new Set(after.junctions.map(pointKeyOf));
    return {
        wiresAdded: after.wires.filter((wire) => !beforeWireIds.has(wire.id)).length,
        wiresRemoved: before.wires.filter((wire) => !afterWireIds.has(wire.id)).length,
        junctionsAdded: after.junctions.filter((point) => !beforeJunctions.has(pointKeyOf(point))).length,
        junctionsRemoved: before.junctions.filter((point) => !afterJunctions.has(pointKeyOf(point))).length,
    };
}
/**
 * Compare the nets of two already-indexed netlists.
 *
 * The union-find groups before and after nets that still share at least one
 * common pin or wire. A group that only contains before nets is a removed net,
 * a group that only contains after nets is an added net, a one-to-one group is
 * the same net (possibly renamed), and a one-to-many or many-to-one group is a
 * split or a merge. Everything else surfaces as pin moves.
 */
function diffNets(before, after, detectRenames) {
    const afterPinKeys = new Set(after.netlist.pins.map((pin) => pinKeyOf(pin.ref, pin.pin)));
    const commonPins = before.netlist.pins.filter((pin) => afterPinKeys.has(pinKeyOf(pin.ref, pin.pin)));
    const commonPinKeys = new Set(commonPins.map((pin) => pinKeyOf(pin.ref, pin.pin)));
    const commonWireIds = [];
    const commonWireKeys = new Set();
    for (const id of before.wireNet.keys()) {
        if (!after.wireNet.has(id))
            continue;
        commonWireIds.push(id);
        commonWireKeys.add(id);
    }
    const beforeNetCount = before.netlist.nets.length;
    const afterNetCount = after.netlist.nets.length;
    const unionFind = createUnionFind(beforeNetCount + afterNetCount);
    for (const pin of commonPins) {
        const key = pinKeyOf(pin.ref, pin.pin);
        const from = before.pinNet.get(key);
        const to = after.pinNet.get(key);
        if (from !== undefined && to !== undefined)
            unionFind.union(from, beforeNetCount + to);
    }
    for (const id of commonWireIds) {
        const from = before.wireNet.get(id);
        const to = after.wireNet.get(id);
        if (from !== undefined && to !== undefined)
            unionFind.union(from, beforeNetCount + to);
    }
    const components = new Map();
    const componentFor = (root) => {
        let component = components.get(root);
        if (!component) {
            component = { before: [], after: [] };
            components.set(root, component);
        }
        return component;
    };
    for (let index = 0; index < beforeNetCount; index += 1) {
        componentFor(unionFind.find(index)).before.push(index);
    }
    for (let index = 0; index < afterNetCount; index += 1) {
        componentFor(unionFind.find(beforeNetCount + index)).after.push(index);
    }
    const beforeSignatures = before.netlist.nets.map((net) => netSignature(net, commonPinKeys, commonWireKeys));
    const added = [];
    const removed = [];
    const renamed = [];
    const structural = [];
    /** Before net index to after net index, for nets matched as a rename. */
    const renameByBefore = new Map();
    for (const component of components.values()) {
        if (component.before.length === 0) {
            for (const index of component.after)
                added.push(toNetSummary(after.netlist.nets[index]));
            continue;
        }
        if (component.after.length === 0) {
            for (const index of component.before) {
                removed.push(toNetSummary(before.netlist.nets[index]));
            }
            continue;
        }
        if (component.before.length === 1 && component.after.length === 1) {
            const from = component.before[0];
            const to = component.after[0];
            const beforeNet = before.netlist.nets[from];
            const afterNet = after.netlist.nets[to];
            const sameShape = beforeSignatures[from] === netSignature(afterNet, commonPinKeys, commonWireKeys);
            if (!detectRenames || !sameShape || beforeNet.name === afterNet.name)
                continue;
            renameByBefore.set(from, to);
            renamed.push({ kind: 'renamed', before: [beforeNet.name], after: [afterNet.name], pins: [] });
            continue;
        }
        if (component.before.length === 1 || component.after.length === 1) {
            structural.push(component);
        }
    }
    const moves = [];
    for (const pin of commonPins) {
        const key = pinKeyOf(pin.ref, pin.pin);
        const beforeIndex = before.pinNet.get(key) ?? null;
        const afterIndex = after.pinNet.get(key) ?? null;
        const beforeName = beforeIndex === null ? null : before.netlist.nets[beforeIndex].name;
        const afterName = afterIndex === null ? null : after.netlist.nets[afterIndex].name;
        // A rename maps every pin that stayed on the net; compare mapped names, not
        // net indices, because the two documents number their nets independently.
        const renamedTo = beforeIndex === null ? undefined : renameByBefore.get(beforeIndex);
        const mappedBeforeName = renamedTo === undefined ? beforeName : after.netlist.nets[renamedTo].name;
        if (mappedBeforeName === afterName)
            continue;
        moves.push({
            ref: pin.ref,
            pin: pin.pin,
            before: beforeName,
            after: afterName,
            beforeIndex,
            afterIndex,
        });
    }
    const consumed = new Set();
    const structuralChanges = [];
    for (const component of structural) {
        const beforeNames = component.before
            .map((index) => before.netlist.nets[index].name)
            .sort(compareNatural);
        const afterNames = component.after
            .map((index) => after.netlist.nets[index].name)
            .sort(compareNatural);
        const pins = moves.filter((move) => move.beforeIndex !== null && component.before.includes(move.beforeIndex));
        for (const move of pins)
            consumed.add(move);
        structuralChanges.push({
            kind: component.before.length === 1 ? 'split' : 'merged',
            before: beforeNames,
            after: afterNames,
            pins: pins.map(toPinMove),
        });
    }
    const groups = new Map();
    for (const move of moves) {
        if (consumed.has(move))
            continue;
        const key = `${move.beforeIndex ?? 'none'}:${move.afterIndex ?? 'none'}`;
        const group = groups.get(key);
        if (group)
            group.push(move);
        else
            groups.set(key, [move]);
    }
    const movedChanges = [...groups.values()].map((group) => {
        const first = group[0];
        return {
            kind: 'pins-moved',
            before: first.before === null ? [] : [first.before],
            after: first.after === null ? [] : [first.after],
            pins: group.map(toPinMove),
        };
    });
    const changed = [...renamed, ...structuralChanges, ...movedChanges].sort(byNetChange);
    for (const change of changed)
        change.pins.sort(byPinThenRef);
    added.sort(byNetName);
    removed.sort(byNetName);
    return {
        added,
        removed,
        changed,
        connectivityChanged: moves.length > 0 || structuralChanges.length > 0,
    };
}
/**
 * Compare two designs.
 *
 * Both documents are canonicalized before comparison, so the result is
 * deterministic and does not depend on the order of the arrays in the input.
 *
 * @param before the document as it was
 * @param after the document as it is now
 * @param options `detectRenames`, on by default
 * @returns parts, nets, geometry counts and a summary, as plain JSON
 * @throws when either document references an unknown symbol or an invalid point
 */
export function diffDesigns(before, after, options = {}) {
    const beforeDesign = canonicalize(before);
    const afterDesign = canonicalize(after);
    const detectRenames = options.detectRenames !== false;
    const parts = diffParts(beforeDesign, afterDesign);
    const beforeBook = indexNetlist(deriveNetlist(beforeDesign));
    const afterBook = indexNetlist(deriveNetlist(afterDesign));
    const nets = diffNets(beforeBook, afterBook, detectRenames);
    const geometry = diffGeometry(beforeDesign, afterDesign);
    return {
        parts,
        nets: { added: nets.added, removed: nets.removed, changed: nets.changed },
        geometry,
        summary: {
            partsAdded: parts.added.length,
            partsRemoved: parts.removed.length,
            partsChanged: parts.changed.length,
            netsAdded: nets.added.length,
            netsRemoved: nets.removed.length,
            netsChanged: nets.changed.length,
            connectivityChanged: nets.connectivityChanged,
        },
    };
}
