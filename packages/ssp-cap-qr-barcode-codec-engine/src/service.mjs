/**
 * SSP Service Adapter for ssp-cap-qr-barcode-codec-engine
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import { decodeBarcode } from './core/decode.js';
import { generateQrCode } from './core/generate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));
  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return { name: spec.name, description: spec.description, inputSchema: spec.input_schema, handler };
  };

  return [
    mkTool('decode_qr_barcode', async (args, { sandbox }) => {
      if (!args || typeof args.image_path !== 'string') {
        throw new SandboxError('E_SANDBOX_VIOLATION', 'Missing required string parameter: image_path');
      }
      const rawPath = args.image_path.trim();
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) {
        const err = new Error(`E_OFFLINE_ONLY: remote URL fetching is disabled in offline Pool-A package: ${rawPath}`);
        err.code = 'E_OFFLINE_ONLY';
        throw err;
      }

      const absPath = sandbox.resolve(rawPath, { mustExist: true, allowRoot: true });
      sandbox.assertNoSymlinkEscape(absPath);
      const st = fs.statSync(absPath);

      if (st.isDirectory()) {
        const images = fs.readdirSync(absPath).filter((f) => /\.(png|jpe?g)$/i.test(f)).sort();
        return {
          found: false,
          content: null,
          format: null,
          engine: null,
          is_directory: true,
          scanned_files: images,
          prompt_injection_flags: [],
        };
      }

      const maxBytes = args.max_input_bytes === undefined ? undefined : Number(args.max_input_bytes);
      const decoded = await decodeBarcode(absPath, { maxBytes });
      const flags = [];
      if (decoded.content) {
        const chk = sandbox.sanitizeUntrustedText(decoded.content, { field: 'decoded_barcode_content' });
        if (chk.flagged) flags.push(...chk.flags);
      }

      return {
        found: decoded.found,
        content: decoded.content,
        format: decoded.format,
        engine: decoded.engine,
        prompt_injection_flags: flags,
      };
    }),

    mkTool('generate_qr_code', async (args, { sandbox }) => {
      if (!args || typeof args.text !== 'string' || args.text.trim() === '') {
        throw new Error('Missing required non-empty string parameter: text');
      }
      const res = await generateQrCode(args.text, {
        size: args.size === undefined ? 256 : Number(args.size),
        errorCorrectionLevel: args.error_correction || 'M',
        outPath: args.out_path,
        sandbox,
      });
      return res;
    }),
  ];
}
