/**
 * Orthogonal routing.
 *
 * `routeOrthogonalAvoiding` finds a path; `routeAll` turns pin-to-pin
 * connections into design wires with it. Both are pure: they return geometry
 * and never edit the design, so the caller decides when to commit the result.
 *
 * The search is A* over a sparse Manhattan grid whose coordinates are the two
 * endpoints, every obstacle's own coordinates and a regular lattice. Only
 * horizontal and vertical moves exist, which makes every result a legal
 * schematic polyline, and a cost on direction changes makes a two-bend detour
 * beat a staircase of equal length.
 *
 * Pins legitimately sit on a symbol body's edge, so a path may touch an
 * obstacle exactly at its start or end point and nowhere else.
 *
 * @module protean/engine/layout/routing
 */
import { listPins } from "../design.js";
import { normalizePoint, samePoint, segmentLength } from "../geometry.js";
import { DesignError } from "../util.js";
import { partBounds } from "./placement.js";
/** Normalize a tick value, turning `-0` into `0` so equal points compare equal. */
function tick(value, name) {
    if (!Number.isFinite(value))
        throw new TypeError(`${name} must be a finite number of ticks`);
    const rounded = Math.round(value);
    return rounded === 0 ? 0 : rounded;
}
/** Validate an option that must be a whole, non-negative number of ticks. */
function wholeTicks(value, name, minimum) {
    if (!Number.isFinite(value))
        throw new RangeError(`${name} must be a finite number of ticks`);
    const rounded = Math.round(value);
    if (rounded < minimum)
        throw new RangeError(`${name} must be at least ${minimum}`);
    return rounded;
}
function normalizeObstacle(obstacle) {
    if (!obstacle || typeof obstacle !== 'object') {
        throw new TypeError('obstacle must be a point, a segment or a rectangle');
    }
    const raw = obstacle;
    if ('x1' in raw || 'y1' in raw || 'x2' in raw || 'y2' in raw) {
        const x1 = tick(Number(raw.x1), 'rectangle x1');
        const y1 = tick(Number(raw.y1), 'rectangle y1');
        const x2 = tick(Number(raw.x2), 'rectangle x2');
        const y2 = tick(Number(raw.y2), 'rectangle y2');
        return {
            kind: 'rect',
            x1: Math.min(x1, x2),
            y1: Math.min(y1, y2),
            x2: Math.max(x1, x2),
            y2: Math.max(y1, y2),
        };
    }
    if ('a' in raw && 'b' in raw) {
        return {
            kind: 'segment',
            a: normalizePoint(raw.a),
            b: normalizePoint(raw.b),
        };
    }
    return { kind: 'point', at: normalizePoint(obstacle) };
}
/** True when the point lies on the closed segment a-b. */
function onSegment(point, a, b) {
    const cross = (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
    if (cross !== 0)
        return false;
    return (point.x >= Math.min(a.x, b.x) &&
        point.x <= Math.max(a.x, b.x) &&
        point.y >= Math.min(a.y, b.y) &&
        point.y <= Math.max(a.y, b.y));
}
/**
 * Intersection of an axis-aligned edge with an arbitrary segment.
 *
 * Graph edges are always horizontal or vertical; the general-segment half is
 * needed because callers pass existing wires and angled keep-out lines.
 */
function edgeHitsSegment(a, b, c, d) {
    if (samePoint(c, d)) {
        return onSegment(c, a, b) ? { kind: 'point', at: { ...c } } : null;
    }
    if (a.y === b.y) {
        const y = a.y;
        const low = Math.min(a.x, b.x);
        const high = Math.max(a.x, b.x);
        if (c.y === d.y) {
            if (c.y !== y)
                return null;
            const overlapLow = Math.max(low, Math.min(c.x, d.x));
            const overlapHigh = Math.min(high, Math.max(c.x, d.x));
            if (overlapLow > overlapHigh)
                return null;
            if (overlapLow < overlapHigh)
                return { kind: 'overlap' };
            return { kind: 'point', at: { x: overlapLow, y } };
        }
        if (c.x === d.x) {
            if (c.x < low || c.x > high)
                return null;
            if (y < Math.min(c.y, d.y) || y > Math.max(c.y, d.y))
                return null;
            return { kind: 'point', at: { x: c.x, y } };
        }
        if (y < Math.min(c.y, d.y) || y > Math.max(c.y, d.y))
            return null;
        const crossing = c.x + ((d.x - c.x) * (y - c.y)) / (d.y - c.y);
        if (crossing < low || crossing > high)
            return null;
        if (crossing === low || crossing === high)
            return { kind: 'point', at: { x: crossing, y } };
        return { kind: 'point', at: { x: Math.round(crossing), y } };
    }
    const x = a.x;
    const low = Math.min(a.y, b.y);
    const high = Math.max(a.y, b.y);
    if (c.x === d.x) {
        if (c.x !== x)
            return null;
        const overlapLow = Math.max(low, Math.min(c.y, d.y));
        const overlapHigh = Math.min(high, Math.max(c.y, d.y));
        if (overlapLow > overlapHigh)
            return null;
        if (overlapLow < overlapHigh)
            return { kind: 'overlap' };
        return { kind: 'point', at: { x, y: overlapLow } };
    }
    if (c.y === d.y) {
        if (c.y < low || c.y > high)
            return null;
        if (x < Math.min(c.x, d.x) || x > Math.max(c.x, d.x))
            return null;
        return { kind: 'point', at: { x, y: c.y } };
    }
    if (x < Math.min(c.x, d.x) || x > Math.max(c.x, d.x))
        return null;
    const crossing = c.y + ((d.y - c.y) * (x - c.x)) / (d.x - c.x);
    if (crossing < low || crossing > high)
        return null;
    if (crossing === low || crossing === high)
        return { kind: 'point', at: { x, y: crossing } };
    return { kind: 'point', at: { x, y: Math.round(crossing) } };
}
/** True when the edge's interior enters the rectangle's open interior. */
function edgeEntersRect(a, b, rect) {
    const lowX = Math.max(Math.min(a.x, b.x), rect.x1);
    const highX = Math.min(Math.max(a.x, b.x), rect.x2);
    const lowY = Math.max(Math.min(a.y, b.y), rect.y1);
    const highY = Math.min(Math.max(a.y, b.y), rect.y2);
    if (lowX > highX || lowY > highY)
        return false;
    if (a.y === b.y) {
        return a.y > rect.y1 && a.y < rect.y2 && lowX < highX;
    }
    return a.x > rect.x1 && a.x < rect.x2 && lowY < highY;
}
function edgeHitsRect(a, b, rect) {
    if (edgeEntersRect(a, b, rect))
        return { kind: 'overlap' };
    const corners = [
        { x: rect.x1, y: rect.y1 },
        { x: rect.x2, y: rect.y1 },
        { x: rect.x2, y: rect.y2 },
        { x: rect.x1, y: rect.y2 },
    ];
    let contact = null;
    for (let index = 0; index < corners.length; index += 1) {
        const hit = edgeHitsSegment(a, b, corners[index], corners[(index + 1) % corners.length]);
        if (!hit)
            continue;
        if (hit.kind === 'overlap')
            return hit;
        contact = hit;
    }
    return contact;
}
/**
 * A node is forbidden unless it is one of the route's endpoints. The endpoints
 * are exempt because a pin may sit exactly on a symbol body's edge.
 */
function blockedNode(point, obstacles, from, to) {
    if (samePoint(point, from) || samePoint(point, to))
        return false;
    for (const obstacle of obstacles) {
        if (obstacle.kind === 'point') {
            if (samePoint(point, obstacle.at))
                return true;
        }
        else if (obstacle.kind === 'segment') {
            if (onSegment(point, obstacle.a, obstacle.b))
                return true;
        }
        else if (point.x >= obstacle.x1 &&
            point.x <= obstacle.x2 &&
            point.y >= obstacle.y1 &&
            point.y <= obstacle.y2) {
            return true;
        }
    }
    return false;
}
/** An edge may graze an obstacle only at the point where the route starts or ends. */
function blockedEdge(a, b, obstacles, from, to) {
    for (const obstacle of obstacles) {
        let contact = null;
        if (obstacle.kind === 'point') {
            contact = onSegment(obstacle.at, a, b) ? { kind: 'point', at: obstacle.at } : null;
        }
        else if (obstacle.kind === 'segment') {
            contact = edgeHitsSegment(a, b, obstacle.a, obstacle.b);
        }
        else {
            contact = edgeHitsRect(a, b, obstacle);
        }
        if (!contact)
            continue;
        if (contact.kind === 'overlap')
            return true;
        if (!samePoint(contact.at, from) && !samePoint(contact.at, to))
            return true;
    }
    return false;
}
/** Merge collinear runs and drop repeated points, so bends equal path vertices - 2. */
function simplifyPath(points) {
    const result = [];
    for (const point of points) {
        const last = result[result.length - 1];
        if (last === undefined) {
            result.push({ ...point });
            continue;
        }
        if (samePoint(last, point))
            continue;
        const before = result[result.length - 2];
        const straight = before !== undefined &&
            ((before.x === last.x && last.x === point.x) ||
                (before.y === last.y && last.y === point.y));
        if (straight) {
            result[result.length - 1] = { ...point };
            continue;
        }
        result.push({ ...point });
    }
    return result;
}
/** True when `a` should be popped before `b`. */
function queueBefore(a, b) {
    return a.f < b.f || (a.f === b.f && a.h < b.h);
}
function pushEntry(heap, entry) {
    let index = heap.length;
    heap.push(entry);
    while (index > 0) {
        const parentIndex = (index - 1) >> 1;
        const parent = heap[parentIndex];
        if (!queueBefore(entry, parent))
            break;
        heap[index] = parent;
        index = parentIndex;
    }
    heap[index] = entry;
}
function popEntry(heap) {
    const top = heap[0];
    if (!top)
        return undefined;
    const last = heap.pop();
    if (heap.length === 0)
        return top;
    let index = 0;
    while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        if (left >= heap.length)
            break;
        const leftEntry = heap[left];
        let child = left;
        if (right < heap.length) {
            const rightEntry = heap[right];
            if (queueBefore(rightEntry, leftEntry))
                child = right;
        }
        const childEntry = heap[child];
        if (!queueBefore(childEntry, last))
            break;
        heap[index] = childEntry;
        index = child;
    }
    heap[index] = last;
    return top;
}
/** The four lattice moves; a state's direction is the index of its last move. */
const MOVES = [
    { dx: 1, dy: 0 },
    { dx: -1, dy: 0 },
    { dx: 0, dy: 1 },
    { dx: 0, dy: -1 },
];
function manhattan(a, b) {
    return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}
function axisCoordinates(extra, low, high, grid) {
    const values = new Set(extra);
    for (let value = Math.ceil(low / grid) * grid; value <= high; value += grid) {
        values.add(value === 0 ? 0 : value);
    }
    return [...values].sort((a, b) => a - b);
}
/**
 * Run A* on the sparse grid.
 *
 * States are (node, incoming direction) pairs, which is what lets the cost
 * count bends without the search losing a cheaper path that arrives from a
 * different side.
 */
function searchOrthogonal(from, to, obstacles, grid, turnCost, margin, maxNodes) {
    const extraX = new Set([from.x, to.x]);
    const extraY = new Set([from.y, to.y]);
    let lowX = Math.min(from.x, to.x);
    let highX = Math.max(from.x, to.x);
    let lowY = Math.min(from.y, to.y);
    let highY = Math.max(from.y, to.y);
    const extend = (x, y) => {
        extraX.add(x);
        extraY.add(y);
        if (x < lowX)
            lowX = x;
        if (x > highX)
            highX = x;
        if (y < lowY)
            lowY = y;
        if (y > highY)
            highY = y;
    };
    for (const obstacle of obstacles) {
        if (obstacle.kind === 'point') {
            extend(obstacle.at.x, obstacle.at.y);
        }
        else if (obstacle.kind === 'segment') {
            extend(obstacle.a.x, obstacle.a.y);
            extend(obstacle.b.x, obstacle.b.y);
        }
        else {
            extend(obstacle.x1, obstacle.y1);
            extend(obstacle.x2, obstacle.y2);
        }
    }
    lowX -= margin;
    highX += margin;
    lowY -= margin;
    highY += margin;
    const latticeCount = (low, high) => Math.floor((high - low) / grid) + 1;
    if (latticeCount(lowX, highX) * latticeCount(lowY, highY) > maxNodes)
        return null;
    const xs = axisCoordinates(extraX, lowX, highX, grid);
    const ys = axisCoordinates(extraY, lowY, highY, grid);
    const nodeCount = xs.length * ys.length;
    if (nodeCount > maxNodes)
        return null;
    const blocked = new Uint8Array(nodeCount);
    for (let yIndex = 0; yIndex < ys.length; yIndex += 1) {
        for (let xIndex = 0; xIndex < xs.length; xIndex += 1) {
            const point = { x: xs[xIndex], y: ys[yIndex] };
            blocked[yIndex * xs.length + xIndex] = blockedNode(point, obstacles, from, to) ? 1 : 0;
        }
    }
    const xIndex = new Map();
    xs.forEach((value, index) => xIndex.set(value, index));
    const yIndex = new Map();
    ys.forEach((value, index) => yIndex.set(value, index));
    const startNode = yIndex.get(from.y) * xs.length + xIndex.get(from.x);
    const goalNode = yIndex.get(to.y) * xs.length + xIndex.get(to.x);
    const directionCount = MOVES.length + 1;
    const stateCount = nodeCount * directionCount;
    const best = new Float64Array(stateCount).fill(Number.POSITIVE_INFINITY);
    const parent = new Int32Array(stateCount).fill(-1);
    const settled = new Uint8Array(stateCount);
    const startState = startNode * directionCount + MOVES.length;
    best[startState] = 0;
    const queue = [];
    const startEstimate = manhattan(from, to);
    pushEntry(queue, { f: startEstimate, h: startEstimate, state: startState });
    let found = -1;
    while (queue.length > 0) {
        const entry = popEntry(queue);
        if (!entry)
            break;
        const state = entry.state;
        if (settled[state])
            continue;
        settled[state] = 1;
        const node = Math.floor(state / directionCount);
        const direction = state % directionCount;
        if (node === goalNode) {
            found = state;
            break;
        }
        const currentX = node % xs.length;
        const currentY = Math.floor(node / xs.length);
        const current = { x: xs[currentX], y: ys[currentY] };
        for (let moveIndex = 0; moveIndex < MOVES.length; moveIndex += 1) {
            const move = MOVES[moveIndex];
            const nextX = currentX + move.dx;
            const nextY = currentY + move.dy;
            if (nextX < 0 || nextX >= xs.length || nextY < 0 || nextY >= ys.length)
                continue;
            const nextNode = nextY * xs.length + nextX;
            if (nextNode !== goalNode && blocked[nextNode] === 1)
                continue;
            const next = { x: xs[nextX], y: ys[nextY] };
            if (blockedEdge(current, next, obstacles, from, to))
                continue;
            const bend = direction !== MOVES.length && direction !== moveIndex ? turnCost : 0;
            const cost = best[state] + segmentLength(current, next) + bend;
            const nextState = nextNode * directionCount + moveIndex;
            if (cost < best[nextState]) {
                best[nextState] = cost;
                parent[nextState] = state;
                const heuristic = manhattan(next, to);
                pushEntry(queue, { f: cost + heuristic, h: heuristic, state: nextState });
            }
        }
    }
    if (found < 0)
        return null;
    const path = [];
    let cursor = found;
    while (cursor !== -1) {
        const node = Math.floor(cursor / directionCount);
        path.push({
            x: xs[node % xs.length],
            y: ys[Math.floor(node / xs.length)],
        });
        cursor = parent[cursor];
    }
    path.reverse();
    return simplifyPath(path);
}
/**
 * Find an orthogonal path between two points that avoids every obstacle.
 *
 * @returns the polyline from `from` to `to` (a single point when they are the
 *   same), or `null` when no legal path fits in the search budget.
 *
 * @throws TypeError when a point or obstacle holds a non-finite coordinate
 * @throws RangeError when an option is out of range
 */
export function routeOrthogonalAvoiding(from, to, obstacles = [], options = {}) {
    const grid = wholeTicks(options.grid ?? 10, 'grid', 1);
    const turnCost = wholeTicks(options.turnCost ?? grid * 10, 'turnCost', 0);
    const margin = wholeTicks(options.margin ?? grid * 20, 'margin', 0);
    const maxNodes = wholeTicks(options.maxNodes ?? 250_000, 'maxNodes', 1);
    const start = normalizePoint(from);
    const end = normalizePoint(to);
    if (samePoint(start, end))
        return [{ ...start }];
    return searchOrthogonal(start, end, obstacles.map(normalizeObstacle), grid, turnCost, margin, maxNodes);
}
function pinKey(ref) {
    return `${ref.ref}\u0000${String(ref.pin)}`;
}
function formatPin(ref) {
    return `${ref.ref}.${String(ref.pin)}`;
}
/**
 * Route a batch of pin-to-pin connections into new wires.
 *
 * The design is not modified: the caller appends the returned wires and decides
 * what to do with the failures. Wire ids continue the engine's `w1`, `w2`, ...
 * convention without reusing an id the design already owns.
 *
 * A connection naming a part or pin that is not on the sheet throws, because
 * that is a caller mistake; `failed` is only for connections that are legal but
 * have no path. Wires produced earlier in the same batch are not obstacles:
 * crossing wires are legal in this engine, and forbidding every crossing would
 * make a dense sheet unroutable.
 */
export function routeAll(design, connections, options = {}) {
    const pinAt = new Map();
    for (const pin of listPins(design))
        pinAt.set(pinKey({ ref: pin.ref, pin: pin.pin }), pin.at);
    const obstacles = [];
    if (options.avoidBodies !== false) {
        for (const part of design.parts) {
            const bounds = partBounds(part);
            obstacles.push({ x1: bounds.minX, y1: bounds.minY, x2: bounds.maxX, y2: bounds.maxY });
        }
    }
    if (options.extraObstacles)
        obstacles.push(...options.extraObstacles);
    const used = new Set(design.wires.map((wire) => wire.id));
    const allocateWireId = () => {
        let index = 1;
        while (used.has(`w${index}`))
            index += 1;
        const id = `w${index}`;
        used.add(id);
        return id;
    };
    const wires = [];
    const failed = [];
    for (const connection of connections) {
        const from = pinAt.get(pinKey(connection.from));
        const to = pinAt.get(pinKey(connection.to));
        if (!from)
            throw new DesignError(`no pin ${formatPin(connection.from)} on the sheet`);
        if (!to)
            throw new DesignError(`no pin ${formatPin(connection.to)} on the sheet`);
        const path = routeOrthogonalAvoiding(from, to, obstacles, options);
        if (!path) {
            failed.push({ connection, from: { ...from }, to: { ...to }, reason: 'unreachable' });
            continue;
        }
        for (let index = 0; index + 1 < path.length; index += 1) {
            wires.push({
                id: allocateWireId(),
                a: { ...path[index] },
                b: { ...path[index + 1] },
            });
        }
    }
    return { wires, failed };
}
