/**
 * Isolated Worker Thread entry for safe exponential-backtracking complexity probing.
 */
import { parentPort, workerData } from "node:worker_threads";

const { pattern, flags = "", prefix = "", pump = "a", failSuffix = "!\u0000", steps = [8, 14, 20, 25] } = workerData || {};

try {
  const sanitizedFlags = String(flags).replace(/[gy]/g, "");
  const rx = new RegExp(pattern, sanitizedFlags);
  const timings = [];
  for (const n of steps) {
    const input = prefix + pump.repeat(n) + failSuffix;
    const t0 = process.hrtime.bigint();
    const matched = rx.test(input);
    const t1 = process.hrtime.bigint();
    const elapsedMs = Number(t1 - t0) / 1e6;
    timings.push({ length: input.length, repeatCount: n, elapsedMs: Number(elapsedMs.toFixed(4)), matched });
  }
  parentPort?.postMessage({ ok: true, timings });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: String(error?.message || error), timings: [] });
}
