/**
 * Driver models: the bridge between the symbol library and the four-value
 * simulator.
 *
 * A model is static data. It says which pins of a symbol drive a net and how
 * the driven level is derived, so adding a device is a table entry instead of a
 * change to the evaluation loop.
 *
 * Symbols absent from {@link PART_MODELS} drive nothing. Most are deliberately
 * not logic at all; `NE555` is a special case: it has outputs, but its internal
 * behaviour is not modelled, so its output pins are listed in
 * {@link UNSUPPORTED_OUTPUTS} for an advisory diagnostic.
 *
 * @module protean/engine/sim/models
 */
import { getSymbol } from "../symbols.js";
import { and, evaluateGate, nand, nor, not, or, xor } from "./logic.js";
/**
 * The driver table.
 *
 * Only the symbols listed here participate in the fixed-point evaluation. The
 * rest of the library (`R`, `C`, `L`, `D`, `LED`, `SW_PUSH`, `LOGICPROBE` and
 * `NE555`) does not drive a logic net; passives and switches are not modelled
 * because the simulator reasons about nets, not currents.
 */
function quadTwoInputDrivers(kind) {
    return [
        { kind, output: '3', inputs: ['1', '2'] },
        { kind, output: '6', inputs: ['4', '5'] },
        { kind, output: '8', inputs: ['9', '10'] },
        { kind, output: '11', inputs: ['12', '13'] },
    ];
}
const DIP14_POWER = { vcc: '14', gnd: '7' };
const DIP16_POWER = { vcc: '16', gnd: '8' };
/** Pins of the 74HC138 decoder, in the order the evaluator reads them. */
const DECODER_INPUTS = ['1', '2', '3', '4', '5', '6'];
/** Output pin order of the 74HC138: ~Y0, ~Y1, ... ~Y7. */
const DECODER_OUTPUTS = ['15', '14', '13', '12', '11', '10', '9', '7'];
/** True for the two strong levels a decoder can act on. */
function isStrong(level) {
    return level === '0' || level === '1';
}
/**
 * One output of a 74HC138: active-low, enabled only by G1=1, ~G2A=~G2B=0.
 *
 * The four-value rules: a definitively disabled decoder drives every output
 * high; a definitively enabled decoder decodes a fully known A/B/C address and
 * drives the selected output low; anything in between (an unknown enable or an
 * unknown address) cannot be predicted and drives X.
 */
function decoderOutput(index) {
    return (inputs) => {
        const [a, b, c, g2a, g2b, g1] = inputs;
        // A definite disable wins even while an address bit is unknown.
        if (g1 === '0' || g2a === '1' || g2b === '1')
            return '1';
        if (g1 !== '1' || g2a !== '0' || g2b !== '0')
            return 'X';
        if (!isStrong(a) || !isStrong(b) || !isStrong(c))
            return 'X';
        const selected = (a === '1' ? 1 : 0) | (b === '1' ? 2 : 0) | (c === '1' ? 4 : 0);
        return index === selected ? '0' : '1';
    };
}
const DECODER_DRIVERS = DECODER_OUTPUTS.map((output, index) => ({
    kind: 'function',
    output,
    inputs: DECODER_INPUTS,
    evaluate: decoderOutput(index),
}));
export const PART_MODELS = {
    PWR_VCC: {
        symbol: 'PWR_VCC',
        drivers: [{ kind: 'fixed', output: '1', level: '1' }],
    },
    PWR_GND: {
        symbol: 'PWR_GND',
        drivers: [{ kind: 'fixed', output: '1', level: '0' }],
    },
    LOGICSTATE: {
        symbol: 'LOGICSTATE',
        drivers: [{ kind: 'stimulus', output: '1' }],
    },
    NOT: {
        symbol: 'NOT',
        drivers: [{ kind: 'gate', gate: 'not', output: 'Q', inputs: ['D'] }],
    },
    AND_2: {
        symbol: 'AND_2',
        drivers: [{ kind: 'gate', gate: 'and', output: 'Q', inputs: ['D0', 'D1'] }],
    },
    OR_2: {
        symbol: 'OR_2',
        drivers: [{ kind: 'gate', gate: 'or', output: 'Q', inputs: ['D0', 'D1'] }],
    },
    NAND_2: {
        symbol: 'NAND_2',
        drivers: [{ kind: 'gate', gate: 'nand', output: 'Q', inputs: ['D0', 'D1'] }],
    },
    NOR_2: {
        symbol: 'NOR_2',
        drivers: [{ kind: 'gate', gate: 'nor', output: 'Q', inputs: ['D0', 'D1'] }],
    },
    XOR_2: {
        symbol: 'XOR_2',
        drivers: [{ kind: 'gate', gate: 'xor', output: 'Q', inputs: ['D0', 'D1'] }],
    },
    AND_3: {
        symbol: 'AND_3',
        drivers: [{ kind: 'gate', gate: 'and', output: 'Q', inputs: ['D0', 'D1', 'D2'] }],
    },
    OR_3: {
        symbol: 'OR_3',
        drivers: [{ kind: 'gate', gate: 'or', output: 'Q', inputs: ['D0', 'D1', 'D2'] }],
    },
    NAND_3: {
        symbol: 'NAND_3',
        drivers: [{ kind: 'gate', gate: 'nand', output: 'Q', inputs: ['D0', 'D1', 'D2'] }],
    },
    NOR_3: {
        symbol: 'NOR_3',
        drivers: [{ kind: 'gate', gate: 'nor', output: 'Q', inputs: ['D0', 'D1', 'D2'] }],
    },
    '74HC00': {
        symbol: '74HC00',
        drivers: quadTwoInputDrivers('nand'),
        power: DIP14_POWER,
    },
    '74HC02': {
        symbol: '74HC02',
        drivers: [
            { kind: 'nor', output: '1', inputs: ['2', '3'] },
            { kind: 'nor', output: '4', inputs: ['5', '6'] },
            { kind: 'nor', output: '10', inputs: ['8', '9'] },
            { kind: 'nor', output: '13', inputs: ['11', '12'] },
        ],
        power: DIP14_POWER,
    },
    '74HC04': {
        symbol: '74HC04',
        drivers: [
            { kind: 'not', output: '2', input: '1' },
            { kind: 'not', output: '4', input: '3' },
            { kind: 'not', output: '6', input: '5' },
            { kind: 'not', output: '8', input: '9' },
            { kind: 'not', output: '10', input: '11' },
            { kind: 'not', output: '12', input: '13' },
        ],
        power: DIP14_POWER,
    },
    '74HC08': {
        symbol: '74HC08',
        drivers: quadTwoInputDrivers('and'),
        power: DIP14_POWER,
    },
    '74HC32': {
        symbol: '74HC32',
        drivers: quadTwoInputDrivers('or'),
        power: DIP14_POWER,
    },
    '74HC86': {
        symbol: '74HC86',
        drivers: quadTwoInputDrivers('xor'),
        power: DIP14_POWER,
    },
    '74HC138': {
        symbol: '74HC138',
        drivers: DECODER_DRIVERS,
        power: DIP16_POWER,
    },
};
/** Classify an active-low control: a floating input is deasserted. */
function activeLow(level) {
    if (level === '0')
        return 'active';
    if (level === '1' || level === 'Z')
        return 'inactive';
    return 'unknown';
}
/** A data input latches its strong level, and X for anything undecided. */
function latched(level) {
    return isStrong(level) ? level : 'X';
}
function stateFromLevels(keys, levels) {
    const state = {};
    keys.forEach((key, index) => {
        state[key] = levels[index] ?? 'X';
    });
    return state;
}
function levelsFromState(state, keys) {
    return keys.map((key) => state[key] ?? 'X');
}
// ---------------------------------------------------------------------------
// 74HC161: 4-bit synchronous binary counter
// ---------------------------------------------------------------------------
const COUNTER_KEYS = ['q0', 'q1', 'q2', 'q3'];
const COUNTER_INPUTS = ['1', '2', '3', '4', '5', '6', '7', '10', '9'];
const COUNTER_OUTPUTS = ['15', '14', '13', '12', '11'];
function counterState(bits) {
    return stateFromLevels(COUNTER_KEYS, bits);
}
function unknownCount() {
    return counterState(['X', 'X', 'X', 'X']);
}
/** The count bits after masking the asynchronous clear input. */
function visibleCount(state, clear) {
    if (clear === '0')
        return ['0', '0', '0', '0'];
    if (clear === 'X')
        return ['X', 'X', 'X', 'X'];
    return levelsFromState(state, COUNTER_KEYS);
}
function incrementCount(state) {
    const bits = levelsFromState(state, COUNTER_KEYS);
    if (!bits.every(isStrong))
        return unknownCount();
    const value = bits.reduce((sum, bit, index) => sum + (bit === '1' ? 1 << index : 0), 0);
    const next = (value + 1) % 16;
    return counterState([0, 1, 2, 3].map((index) => ((next >> index) & 1 ? '1' : '0')));
}
/** Ripple-carry output: high at count 15 only while ENT enables the carry. */
function rippleCarry(bits, ent) {
    if (ent === '0')
        return '0';
    if (!bits.every(isStrong))
        return 'X';
    if (!bits.every((bit) => bit === '1'))
        return '0';
    return ent === '1' ? '1' : 'X';
}
const COUNTER_161 = {
    kind: 'machine',
    symbol: '74HC161',
    power: DIP16_POWER,
    initial: counterState(['0', '0', '0', '0']),
    inputs: COUNTER_INPUTS,
    outputs: COUNTER_OUTPUTS,
    step(state, context) {
        const clear = activeLow(context.low('1'));
        if (clear === 'active')
            return counterState(['0', '0', '0', '0']);
        if (clear === 'unknown')
            return unknownCount();
        if (!context.rising('2'))
            return state;
        const load = activeLow(context.low('9'));
        if (load === 'active') {
            return counterState([
                latched(context.low('3')),
                latched(context.low('4')),
                latched(context.low('5')),
                latched(context.low('6')),
            ]);
        }
        if (load === 'unknown')
            return unknownCount();
        const enp = context.low('7');
        const ent = context.low('10');
        if (enp === '1' && ent === '1')
            return incrementCount(state);
        if (enp === '0' || ent === '0')
            return state;
        // An undecided enable could have counted or held, so the count is unknown.
        return unknownCount();
    },
    evaluate(state, readPin, powered, realtimeAsync = true) {
        if (!powered) {
            return {
                '15': 'X',
                '14': 'X',
                '13': 'X',
                '12': 'X',
                '11': 'X',
            };
        }
        const bits = realtimeAsync
            ? visibleCount(state, readPin('1'))
            : levelsFromState(state, COUNTER_KEYS);
        return {
            '15': rippleCarry(bits, readPin('10')),
            '14': bits[0] ?? 'X',
            '13': bits[1] ?? 'X',
            '12': bits[2] ?? 'X',
            '11': bits[3] ?? 'X',
        };
    },
};
// ---------------------------------------------------------------------------
// 74HC595: 8-bit serial-in, parallel-out shift register with output latch
// ---------------------------------------------------------------------------
// shift[0] is the first stage (feeds QA); shift[7] is QH, which also drives QH'.
const SHIFT_KEYS = ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'];
const LATCH_KEYS = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'];
const SHIFT_INPUTS = ['14', '13', '12', '11', '10'];
const SHIFT_OUTPUTS = ['1', '2', '3', '4', '5', '6', '7', '15', '9'];
/** Output pin of each latch bit, in QA..QH order. */
const SHIFT_PARALLEL_PINS = ['15', '1', '2', '3', '4', '5', '6', '7'];
function shiftState(shift, latch) {
    return {
        ...stateFromLevels(SHIFT_KEYS, shift),
        ...stateFromLevels(LATCH_KEYS, latch),
    };
}
function shiftRegisterState(state) {
    return levelsFromState(state, SHIFT_KEYS);
}
function outputLatchState(state) {
    return levelsFromState(state, LATCH_KEYS);
}
const SHIFT_REGISTER_595 = {
    kind: 'machine',
    symbol: '74HC595',
    power: DIP16_POWER,
    initial: shiftState(['0', '0', '0', '0', '0', '0', '0', '0'], ['0', '0', '0', '0', '0', '0', '0', '0']),
    inputs: SHIFT_INPUTS,
    outputs: SHIFT_OUTPUTS,
    step(state, context) {
        const clear = activeLow(context.low('10'));
        let shift = shiftRegisterState(state);
        if (clear === 'active') {
            shift = ['0', '0', '0', '0', '0', '0', '0', '0'];
        }
        else if (clear === 'unknown') {
            shift = ['X', 'X', 'X', 'X', 'X', 'X', 'X', 'X'];
        }
        else if (context.rising('11')) {
            // SER enters the first stage; every later stage takes its predecessor.
            shift = [latched(context.low('14')), ...shift.slice(0, 7)];
        }
        let latch = outputLatchState(state);
        // ~SRCLR clears only the shift stages; it does not block RCLK from
        // latching the already-cleared stages into the output register.
        if (context.rising('12'))
            latch = [...shift];
        return shiftState(shift, latch);
    },
    evaluate(state, readPin, powered, realtimeAsync = true) {
        if (!powered) {
            return {
                '15': 'X',
                '1': 'X',
                '2': 'X',
                '3': 'X',
                '4': 'X',
                '5': 'X',
                '6': 'X',
                '7': 'X',
                '9': 'X',
            };
        }
        const oe = readPin('13');
        // ~OE high releases the outputs; an unknown or floating ~OE cannot say
        // whether the outputs are driven or floating, so they read X.
        const release = oe === '1' ? 'Z' : oe === '0' ? '0' : 'X';
        const latch = outputLatchState(state);
        const outputs = {};
        SHIFT_PARALLEL_PINS.forEach((pin, index) => {
            outputs[pin] = release === '0' ? (latch[index] ?? '0') : release;
        });
        // QH' is the shift register's last stage and ignores ~OE.
        const clear = readPin('10');
        outputs['9'] = !realtimeAsync
            ? (state['s7'] ?? '0')
            : clear === '0'
                ? '0'
                : clear === 'X'
                    ? 'X'
                    : (state['s7'] ?? '0');
        return outputs;
    },
};
/**
 * The sequential model table.
 *
 * A symbol listed here is evaluated cycle by cycle instead of combinationally:
 * independent flip-flop packages list their units, while a device with shared
 * state (a counter, a shift register) supplies a state machine. Adding another
 * edge-triggered package is a table entry, not a change to the evaluation loop.
 */
export const SEQUENTIAL_MODELS = {
    '74HC74': {
        kind: 'flipflops',
        symbol: '74HC74',
        units: [
            { clock: '3', data: '2', clear: '1', preset: '4', q: '5', qn: '6' },
            { clock: '11', data: '12', clear: '13', preset: '10', q: '9', qn: '8' },
        ],
        power: DIP14_POWER,
    },
    '74HC161': COUNTER_161,
    '74HC595': SHIFT_REGISTER_595,
};
/** The sequential model for a symbol, or `undefined` when it is not clocked. */
export function sequentialModelForSymbol(symbol) {
    return SEQUENTIAL_MODELS[canonicalSymbol(symbol)];
}
/**
 * Output pins of parts that have a logic role the simulator does not model.
 *
 * Reported as `unsupported-part` rather than silently treated as floating, so
 * an agent knows which part of the result is not simulated.
 */
export const UNSUPPORTED_OUTPUTS = {
    'NE555': ['3', '7'],
};
/** Symbols documented as carrying no logic model at all. */
export const NON_LOGIC_SYMBOLS = [
    'R',
    'C',
    'L',
    'D',
    'LED',
    'SW_PUSH',
    'LOGICPROBE',
    'NE555',
];
/**
 * Canonicalize a symbol name the same way the design document does, falling
 * back to the raw name when the library does not know it.
 */
function canonicalSymbol(name) {
    try {
        return getSymbol(name).name;
    }
    catch {
        return String(name ?? '');
    }
}
/** The model for a symbol, or `undefined` when the symbol drives nothing. */
export function modelForSymbol(symbol) {
    return PART_MODELS[canonicalSymbol(symbol)];
}
/** Known-but-unmodelled output pins of a symbol, when there are any. */
export function unsupportedOutputsFor(symbol) {
    return UNSUPPORTED_OUTPUTS[canonicalSymbol(symbol)];
}
/**
 * Normalize one stimulus level. The interface only allows `'0'` and `'1'`, but
 * tool callers reach this code with JSON, so numbers and padded strings are
 * accepted too. Anything else is ignored rather than guessed at.
 */
export function normalizeStimulusLevel(value) {
    if (typeof value === 'number') {
        if (value === 0)
            return '0';
        if (value === 1)
            return '1';
        return undefined;
    }
    if (typeof value !== 'string')
        return undefined;
    const text = value.trim();
    if (text === '0')
        return '0';
    if (text === '1')
        return '1';
    return undefined;
}
const BINARY_GATES = {
    nand,
    and,
    or,
    xor,
    nor,
};
/** Input pins a driver reads; empty for fixed rails and stimuli. */
export function driverInputs(driver) {
    if (driver.kind === 'fixed' || driver.kind === 'stimulus')
        return [];
    if (driver.kind === 'not')
        return [driver.input];
    if (driver.kind === 'function')
        return driver.inputs;
    return driver.inputs;
}
/** Compute the output level of a combinational driver model. */
export function evaluateDriver(driver, part, readPin, powered, states) {
    if (driver.kind === 'fixed')
        return driver.level;
    if (driver.kind === 'stimulus')
        return stimulusLevel(part, states);
    if (!powered)
        return 'X';
    if (driver.kind === 'not')
        return not(readPin(driver.input));
    if (driver.kind === 'function')
        return driver.evaluate(driver.inputs.map(readPin));
    if (driver.kind === 'gate')
        return evaluateGate(driver.gate, driver.inputs.map(readPin));
    return BINARY_GATES[driver.kind](readPin(driver.inputs[0]), readPin(driver.inputs[1]));
}
/**
 * Level a `LOGICSTATE` part forces onto its net.
 *
 * Precedence: an explicit `states[ref]` override, then the part's
 * `properties.logic`, then the default `'0'`.
 */
export function stimulusLevel(part, states) {
    const override = normalizeStimulusLevel(states?.[part.ref]);
    if (override !== undefined)
        return override;
    const property = normalizeStimulusLevel(part.properties?.['logic']);
    if (property !== undefined)
        return property;
    return '0';
}
