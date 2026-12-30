/**
 * Worker-thread sandboxed ReDoS complexity profiler.
 * Never blocks the host event loop: terminates runaway workers at timeoutMs.
 */
import { Worker } from "node:worker_threads";
import { analyzeRegexStructure } from "./scanner.mjs";

const WORKER_URL = new URL("./regex-worker.mjs", import.meta.url);

export function buildRemediationAdvice(analysis) {
  const tips = [
    "Enforce a strict input length limit before invoking RegExp.test/exec (e.g., if (input.length > 256) return false).",
  ];
  const kinds = new Set((analysis?.findings || []).map((f) => f.kind));
  if (kinds.has("nested_quantifier")) {
    tips.push("Flatten nested quantifiers: replace constructs like (a+)+ or ([a-z0-9_]+)+ with a single flat quantifier ^[a-z0-9_]+$.");
  }
  if (kinds.has("ambiguous_alternation_loop")) {
    tips.push("Make alternation branches inside loops mutually disjoint so only one branch can match at any character position.");
  }
  if (kinds.has("overlapping_adjacent_quantifiers")) {
    tips.push("Replace greedy/lazy wildcards (.*) between delimiters with negated character classes like [^>]* or [^\\s]*.");
  }
  if (kinds.has("backreference_quantifier")) {
    tips.push("Avoid quantified backreferences (\\1+) and validate repeated segments procedurally in code.");
  }
  return tips;
}

export const MAX_STEP_REPEAT = 64;
export const MAX_STEPS_COUNT = 16;
export const MIN_TIMEOUT_MS = 50;
export const MAX_TIMEOUT_MS = 2000;

export async function stressTestRegex({ pattern, flags = "", timeoutMs = 220, steps = [8, 14, 20, 25] } = {}) {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > 4096) {
    const err = new Error("pattern must be a non-empty string (<= 4096 chars)");
    err.code = "E_INVALID_INPUT";
    throw err;
  }
  const tMs = Number(timeoutMs);
  if (!Number.isFinite(tMs) || tMs < MIN_TIMEOUT_MS || tMs > MAX_TIMEOUT_MS) {
    const err = new Error(`timeout_ms must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
    err.code = "E_INVALID_INPUT";
    throw err;
  }
  timeoutMs = Math.trunc(tMs);
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS_COUNT) {
    const err = new Error(`steps must be an array of 1..${MAX_STEPS_COUNT} positive integers`);
    err.code = "E_INVALID_INPUT";
    throw err;
  }
  for (const n of steps) {
    if (!Number.isInteger(n) || n < 1 || n > MAX_STEP_REPEAT) {
      const err = new Error(`Each step repeat count must be an integer in [1, ${MAX_STEP_REPEAT}], got ${n}`);
      err.code = "E_INVALID_INPUT";
      throw err;
    }
  }
  const analysis = analyzeRegexStructure(pattern, flags);
  const { prefix, pump, failSuffix } = analysis.attackVector;

  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(WORKER_URL, {
      workerData: { pattern, flags, prefix, pump, failSuffix, steps },
    });

    const finalize = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        pattern,
        flags,
        staticRisk: analysis.risk,
        findings: analysis.findings,
        attackVector: analysis.attackVector,
        remediation: buildRemediationAdvice(analysis),
        ...payload,
      });
    };

    const timer = setTimeout(async () => {
      try {
        await worker.terminate();
      } catch {
        /* ignore */
      }
      finalize({
        verdict: "exponential_timeout",
        timedOut: true,
        timeoutMs,
        timings: [],
        summary: `Worker aborted after ${timeoutMs} ms on pathological pump input (confirmed catastrophic backtracking).`,
      });
    }, timeoutMs);

    worker.on("message", (msg) => {
      try {
        worker.terminate().catch(() => {});
      } catch {
        /* ignore */
      }
      if (!msg?.ok) {
        finalize({
          verdict: "invalid_regex",
          timedOut: false,
          error: msg?.error || "Worker execution failed",
          timings: [],
          summary: msg?.error || "Invalid regex",
        });
        return;
      }

      const timings = msg.timings || [];
      const prev = timings.length >= 2 ? timings[timings.length - 2].elapsedMs : 0;
      const last = timings.length >= 1 ? timings[timings.length - 1].elapsedMs : 0;
      const ratio = prev > 0.005 ? last / prev : last > 1 ? last / 0.01 : 1;

      let verdict = "linear_safe";
      let summary = `Completed safely in ${last.toFixed(2)} ms at length ${timings[timings.length - 1]?.length ?? 0}.`;
      if (ratio >= 6 && last >= 2) {
        verdict = "exponential";
        summary = `Super-linear exponential spike detected (${prev.toFixed(2)} ms -> ${last.toFixed(2)} ms, ${ratio.toFixed(1)}x growth).`;
      } else if (ratio >= 2.6 && last >= 0.5) {
        verdict = "polynomial";
        summary = `Polynomial latency growth detected (${prev.toFixed(2)} ms -> ${last.toFixed(2)} ms, ${ratio.toFixed(1)}x growth).`;
      }

      finalize({
        verdict,
        timedOut: false,
        growthRatio: Number(ratio.toFixed(2)),
        timings,
        summary,
      });
    });

    worker.on("error", (err) => {
      finalize({
        verdict: "invalid_regex",
        timedOut: false,
        error: String(err?.message || err),
        timings: [],
        summary: String(err?.message || err),
      });
    });
  });
}
