/**
 * Real footprint library.
 *
 * A package is a fixed arrangement of copper pads in footprint-local ticks. It
 * carries no pad ids: the schematic pin order decides which pin owns which pad,
 * and {@link footprintFor} assigns the ids position by position. Every
 * coordinate is an integer tick of 0.01 inch, so 100 mil is 10 ticks, 50 mil is
 * 5 ticks and 10 mil is 1 tick.
 *
 * The table is intentionally small and explicit. It is a bootstrap for the
 * import path, not a supplier CAD library: a real design can override the
 * package per reference or symbol in `pcbFromDesign`.
 *
 * @module protean/engine/pcb/library
 */
import { normalizePoint } from "../geometry.js";
import { getSymbol } from "../symbols.js";
import { DesignError } from "../util.js";
function pad(at, w, h) {
    return { at: { x: at.x, y: at.y }, size: { w, h }, layer: 'top', shape: 'rect' };
}
/**
 * A through-hole pad: same copper rectangle, plus the hole the drill makes.
 * The drill defaults to 40 mil (4 ticks), a legal plated hole above the DRC's
 * 30 mil minimum, so the library never ships a package its own rules reject.
 */
function holePad(at, w, h, drill = 4) {
    return { ...pad(at, w, h), throughHole: true, drill };
}
/**
 * Dual-inline style layout: the left column runs top to bottom, then the right
 * column repeats the same rows. This is also the pin order of the schematic's
 * DIP symbols, so pad ids line up with pins without extra bookkeeping.
 */
function dualInline(halfWidth, rows, w, h, drill) {
    const make = (y, x) => drill === undefined ? pad({ x, y }, w, h) : holePad({ x, y }, w, h, drill);
    return [...rows.map((y) => make(y, -halfWidth)), ...rows.map((y) => make(y, halfWidth))];
}
function define(name, title, pads) {
    return { name, title, pads };
}
/**
 * The built-in packages.
 *
 * SOIC-8 pads are 6 ticks wide and 2 ticks tall: the card's table writes the
 * nominal size as "2x6", but a 6-tick dimension along the 5-tick (50 mil) row
 * pitch would make neighbouring pads overlap. The long side therefore runs
 * outward (x) and the short side along the pitch (y), which is also how a real
 * SOIC-8 land pattern is drawn. The rows start at -8 rather than -7.5 because
 * 50 mil cannot be centred symmetrically on the integer tick grid.
 */
export const PACKAGES = {
    'DIP-8': define('DIP-8', '8-pin DIP', dualInline(15, [-15, -5, 5, 15], 6, 6, 4)),
    'DIP-14': define('DIP-14', '14-pin DIP', dualInline(15, [-30, -20, -10, 0, 10, 20, 30], 6, 6, 4)),
    'DIP-16': define('DIP-16', '16-pin DIP', dualInline(15, [-35, -25, -15, -5, 5, 15, 25, 35], 6, 6, 4)),
    'SOIC-8': define('SOIC-8', '8-pin SOIC', dualInline(12, [-8, -3, 2, 7], 6, 2)),
    'SOT-23': define('SOT-23', 'SOT-23 transistor', [
        pad({ x: -4, y: -3 }, 3, 4),
        pad({ x: -4, y: 3 }, 3, 4),
        pad({ x: 4, y: 0 }, 3, 4),
    ]),
    '0603': define('0603', '0603 chip', [
        pad({ x: -3, y: 0 }, 3, 4),
        pad({ x: 3, y: 0 }, 3, 4),
    ]),
    '0805': define('0805', '0805 chip', [
        pad({ x: -4, y: 0 }, 4, 5),
        pad({ x: 4, y: 0 }, 4, 5),
    ]),
    'THT-2': define('THT-2', '2-pin through hole', [
        holePad({ x: -5, y: 0 }, 6, 6),
        holePad({ x: 5, y: 0 }, 6, 6),
    ]),
    'TO-92': define('TO-92', 'TO-92 transistor', [
        holePad({ x: -5, y: -3 }, 5, 5),
        holePad({ x: 0, y: 3 }, 5, 5),
        holePad({ x: 5, y: -3 }, 5, 5),
    ]),
};
/**
 * Default package per symbol name. `null` marks a symbol that is not a
 * physical part (power flags and simulation stimuli) and must not become a
 * footprint.
 */
const SYMBOL_PACKAGES = {
    R: '0603',
    C: '0603',
    L: '0603',
    D: '0603',
    LED: '0603',
    SW_PUSH: 'THT-2',
    NE555: 'DIP-8',
    '74HC00': 'DIP-14',
    '74HC02': 'DIP-14',
    '74HC04': 'DIP-14',
    '74HC08': 'DIP-14',
    '74HC32': 'DIP-14',
    '74HC74': 'DIP-14',
    '74HC86': 'DIP-14',
    '74HC138': 'DIP-16',
    '74HC161': 'DIP-16',
    '74HC595': 'DIP-16',
    // Digital gates are simulator primitives for the Proteus bridge, not a
    // purchasable package: their pin count is the model's pins, not a land
    // pattern, so they never become a footprint.
    NOT: null,
    AND_2: null,
    OR_2: null,
    NAND_2: null,
    NOR_2: null,
    XOR_2: null,
    AND_3: null,
    OR_3: null,
    NAND_3: null,
    NOR_3: null,
    CLOCK: null,
    LOGICSTATE: null,
    LOGICPROBE: null,
    PWR_VCC: null,
    PWR_GND: null,
};
/** Describe the library for a tool listing, sorted by name. */
export function listPackages() {
    return Object.keys(PACKAGES)
        .sort()
        .map((name) => {
        const packageDef = PACKAGES[name];
        return { name: packageDef.name, title: packageDef.title, pads: packageDef.pads.length };
    });
}
/**
 * Look up a package by name.
 *
 * @throws when the package is unknown; the message lists the available names
 */
export function getPackage(name) {
    const key = String(name ?? '');
    const packageDef = PACKAGES[key];
    if (!packageDef) {
        throw new DesignError(`unknown package ${JSON.stringify(key)}; available: ${Object.keys(PACKAGES).sort().join(', ')}`);
    }
    return packageDef;
}
/**
 * Default package for a symbol, or `null` when the symbol is not physical.
 *
 * Explicitly mapped symbols win. A symbol the library does not know falls back
 * to a package that matches its pin count, so a new two-terminal part still
 * imports without a library entry.
 */
export function packageForSymbol(symbol) {
    let canonical;
    let pins;
    try {
        const def = getSymbol(String(symbol ?? ''));
        canonical = def.name;
        pins = def.pins.length;
    }
    catch {
        return null;
    }
    if (Object.hasOwn(SYMBOL_PACKAGES, canonical))
        return SYMBOL_PACKAGES[canonical] ?? null;
    // A one-pin symbol is a stimulus or flag, not a part with a land pattern.
    if (pins < 2)
        return null;
    if (pins === 2)
        return 'THT-2';
    if (pins <= 8)
        return 'DIP-8';
    if (pins <= 14)
        return 'DIP-14';
    return 'DIP-16';
}
/**
 * Create one footprint by assigning `padIds` to the package pads in position
 * order.
 *
 * @throws DesignError when the pad count of the package and the pin count of
 *   the part differ, because there is no honest way to guess the mapping
 */
export function footprintFor(packageName, ref, at, padIds) {
    const packageDef = getPackage(packageName);
    if (packageDef.pads.length !== padIds.length) {
        throw new DesignError(`package ${packageDef.name} has ${packageDef.pads.length} pad(s) but part ${ref} has ${padIds.length} pin(s); pad ids cannot be assigned`);
    }
    const origin = normalizePoint(at);
    const pads = packageDef.pads.map((packagePad, index) => ({
        id: String(padIds[index]),
        at: { x: packagePad.at.x, y: packagePad.at.y },
        size: { w: packagePad.size.w, h: packagePad.size.h },
        layer: packagePad.layer,
        shape: packagePad.shape,
        // Through-hole fields are optional: a surface-mount package keeps the
        // exact pad shape it had before the flag existed.
        ...(packagePad.throughHole === undefined ? {} : { throughHole: packagePad.throughHole }),
        ...(packagePad.drill === undefined ? {} : { drill: packagePad.drill }),
    }));
    return { ref, at: origin, pads };
}
