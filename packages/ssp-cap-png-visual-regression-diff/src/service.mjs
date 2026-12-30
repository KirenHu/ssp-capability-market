/**
 * SSP Service Adapter for ssp-cap-png-visual-regression-diff
 * Wraps vendored offline CJS visual regression engine strictly inside --data tenant sandbox.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const ENGINE_BIN = path.join(PKG_ROOT, 'vendor', 'runtime', 'proofstage.cjs');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngHeaderStrict(absPath) {
  const buf = fs.readFileSync(absPath);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error(`Invalid or truncated PNG file (missing PNG signature): ${path.basename(absPath)}`);
  }
  const ihdrType = buf.subarray(12, 16).toString('ascii');
  if (ihdrType !== 'IHDR') {
    throw new Error(`Corrupt PNG file (missing IHDR chunk): ${path.basename(absPath)}`);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0 || width > 32768 || height > 32768) {
    throw new Error(`Invalid PNG dimensions (${width}x${height}) in ${path.basename(absPath)}`);
  }
  // Ensure IEND chunk marker exists (guards against truncated PNG streams)
  if (!buf.includes(Buffer.from('IEND', 'ascii'))) {
    throw new Error(`Truncated PNG file (missing IEND chunk): ${path.basename(absPath)}`);
  }
  return { width, height, sizeBytes: buf.length };
}

function clampIgnoreRegions(regions, width, height) {
  if (!Array.isArray(regions)) return [];
  const out = [];
  for (const r of regions) {
    const x1 = Math.max(0, Math.min(width, Math.floor(Number(r.x) || 0)));
    const y1 = Math.max(0, Math.min(height, Math.floor(Number(r.y) || 0)));
    const x2 = Math.max(0, Math.min(width, Math.floor((Number(r.x) || 0) + (Number(r.w) || 0))));
    const y2 = Math.max(0, Math.min(height, Math.floor((Number(r.y) || 0) + (Number(r.h) || 0))));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w > 0 && h > 0) {
      out.push({ x: x1, y: y1, width: w, height: h });
    }
  }
  return out;
}

function invokeEngineMcp(toolName, toolArgs, dataDir) {
  const stateDir = path.join(dataDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const reqs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ssp-bridge', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: toolArgs } },
  ];
  const res = spawnSync('node', [ENGINE_BIN, 'mcp'], {
    input: reqs.map((r) => JSON.stringify(r)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 20 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: dataDir,
      YUNFAN_HOME: dataDir,
      PROOFSTAGE_HOME: stateDir,
      DO_NOT_TRACK: '1',
      YUNFAN_NO_ATTRIBUTION: '1',
    },
  });
  if (res.error) throw new Error(`Visual diff engine error: ${res.error.message}`);
  const lines = (res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  let callResp = null;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed.id === 2) { callResp = parsed; break; }
    } catch {}
  }
  if (!callResp) {
    throw new Error(`Visual diff engine returned no response: ${(res.stderr || res.stdout || '').slice(0, 400)}`);
  }
  if (callResp.error) {
    throw new Error(callResp.error.message || 'Visual diff engine RPC error');
  }
  const textPayload = callResp.result?.content?.[0]?.text || '';
  if (callResp.result?.isError) {
    throw new Error(textPayload || 'Visual diff engine tool error');
  }
  try {
    return JSON.parse(textPayload);
  } catch {
    const firstBrace = textPayload.indexOf('{');
    if (firstBrace >= 0) {
      try { return JSON.parse(textPayload.slice(firstBrace)); } catch {}
    }
    return { raw_text: textPayload };
  }
}

export function createServiceTools() {
  const manifest = loadManifest();
  const byName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mk = (name, handler) => {
    const spec = byName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mk('compare_visual_png', async (args, { dataDir, sandbox }) => {
      const baseAbs = sandbox.resolve(args.baseline_path, { mustExist: true, allowRoot: true });
      if (fs.statSync(baseAbs).isDirectory() && !args.candidate_path) {
        return {
          passed: true,
          diff_pixels: 0,
          total_pixels: 0,
          diff_percent: 0,
          dimensions_match: true,
          changed_regions: [],
          note: 'No PNG baseline/candidate pair specified in empty directory.',
        };
      }
      if (!args.candidate_path) {
        throw new Error('Missing required parameter: candidate_path');
      }
      const candAbs = sandbox.resolve(args.candidate_path, { mustExist: true, allowRoot: false });
      const baseMeta = readPngHeaderStrict(baseAbs);
      const candMeta = readPngHeaderStrict(candAbs);

      if (baseMeta.width !== candMeta.width || baseMeta.height !== candMeta.height) {
        return {
          passed: false,
          diff_pixels: -1,
          total_pixels: baseMeta.width * baseMeta.height,
          diff_percent: 100,
          dimensions_match: false,
          baseline_dimensions: { width: baseMeta.width, height: baseMeta.height },
          candidate_dimensions: { width: candMeta.width, height: candMeta.height },
          changed_regions: [],
        };
      }

      let heatmapAbs;
      if (args.out_diff_path) {
        heatmapAbs = sandbox.resolve(args.out_diff_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(heatmapAbs), { recursive: true });
      }
      const clampedRegions = clampIgnoreRegions(args.ignore_regions, baseMeta.width, baseMeta.height);
      const mcpArgs = {
        baselinePath: baseAbs,
        candidatePath: candAbs,
        threshold: args.threshold ?? 0.1,
        maxDiffPercent: args.max_diff_percent ?? 0.5,
        includeHeatmap: Boolean(heatmapAbs),
        ...(heatmapAbs ? { heatmapPath: heatmapAbs } : {}),
        ...(clampedRegions.length > 0 ? { ignoreRegions: clampedRegions } : {}),
      };
      const raw = invokeEngineMcp('proofstage_compare_visual', mcpArgs, dataDir);
      const totalPixels = raw.totalPixels ?? (baseMeta.width * baseMeta.height);
      const diffPixels = raw.diffPixels ?? raw.mismatchedPixels ?? 0;
      const diffPercent = raw.diffPercent ?? Number(((diffPixels / Math.max(1, totalPixels)) * 100).toFixed(4));
      const maxDiff = args.max_diff_percent ?? 0.5;
      const passed = typeof raw.passed === 'boolean' ? raw.passed : (diffPercent <= maxDiff);
      return {
        passed,
        diff_pixels: diffPixels,
        total_pixels: totalPixels,
        diff_percent: diffPercent,
        dimensions_match: true,
        changed_regions: raw.regions || raw.changedRegions || raw.boundingBoxes || [],
        diff_image_path: heatmapAbs && fs.existsSync(heatmapAbs) ? sandbox.toRelative(heatmapAbs) : undefined,
        engine_detail: raw,
      };
    }),

    mk('heal_broken_selectors', async (args, { dataDir, sandbox }) => {
      const htmlAbs = sandbox.resolve(args.html_path, { mustExist: true, allowRoot: false });
      const html = fs.readFileSync(htmlAbs, 'utf8');
      let previousHtml;
      if (args.previous_html_path) {
        const prevAbs = sandbox.resolve(args.previous_html_path, { mustExist: true, allowRoot: false });
        previousHtml = fs.readFileSync(prevAbs, 'utf8');
      }
      const san = sanitizeUntrustedText(html, { field: 'html', maxLength: 500000 });
      const raw = invokeEngineMcp(
        'proofstage_heal_selectors',
        {
          html,
          ...(previousHtml ? { previousHtml } : {}),
          brokenSelectors: args.broken_selectors,
          maxCandidates: args.max_candidates ?? 5,
        },
        dataDir
      );
      return {
        healed: Array.isArray(raw.results) ? raw.results : Array.isArray(raw.healed) ? raw.healed : [raw],
        prompt_injection_flags: san.flags,
      };
    }),

    mk('compile_user_journey', async (args, { dataDir, sandbox }) => {
      const jAbs = sandbox.resolve(args.journey_path, { mustExist: true, allowRoot: false });
      const journeyText = fs.readFileSync(jAbs, 'utf8');
      const san = sanitizeUntrustedText(journeyText, { field: 'journey', maxLength: 200000 });
      const raw = invokeEngineMcp(
        'proofstage_compile_journey',
        {
          journey: journeyText,
          ...(args.base_url ? { baseUrl: args.base_url } : {}),
        },
        dataDir
      );
      const specCode = raw.code || raw.specCode || raw.spec || raw.raw_text || JSON.stringify(raw);
      let outRel;
      if (args.out_spec_path) {
        const dst = sandbox.resolve(args.out_spec_path, { mustExist: false, allowRoot: false });
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, specCode, 'utf8');
        outRel = sandbox.toRelative(dst);
      }
      return {
        spec_code: specCode,
        out_spec_path: outRel,
        prompt_injection_flags: san.flags,
      };
    }),
  ];
}
