/**
 * Public surface of the engine. Nothing here depends on the Harness: the same
 * module backs the plugin tools, the MCP server and the tests.
 *
 * @module protean/engine
 */
export * from "./util.js";
export * from "./geometry.js";
export * from "./symbols.js";
export * from "./design.js";
export * from "./nets.js";
export * from "./erc.js";
export * from "./bom.js";
export * from "./edits.js";
export * from "./journal.js";
export * from "./render.js";
export * from "./report.js";
export * from "./analysis/index.js";
export * from "./diff/index.js";
export * from "./layout/index.js";
export * from "./pcb/index.js";
export * from "./sim/index.js";
export * from "./testbench/index.js";
export * from "./interop/index.js";
