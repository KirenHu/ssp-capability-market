/**
 * SSP Service Adapter for ssp-cap-pptx-deck-engine
 * Binds manifest tool declarations to offline PPTX/HTML/Brand-Kit engine strictly inside --data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxError } from './lib/sandbox.mjs';
import {
  buildDeckAsync,
  extractPptxSlides,
  absorbPptx,
  mergeDecks,
  auditBrandCompliance,
  buildBrandKitFromAbsorbed,
  normalizeBrandKit,
  readDeckProject,
  loadWorkspaceBrandKit,
} from './core/scripts/deck-advanced.mjs';
import { openZipArchive } from './core/scripts/deck-utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function resolveTenantPath(sandbox, userPath, { allowRoot = false } = {}) {
  if (typeof userPath !== 'string' || userPath.trim().length === 0) {
    throw new SandboxError('E_SANDBOX_VIOLATION', 'Path parameter must be a non-empty string.');
  }
  const trimmed = userPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Home directory expansion (~) is forbidden: ${userPath}`);
  }
  return sandbox.resolve(trimmed, { mustExist: false, allowRoot });
}

function listDecksInDir(dirPath, sandbox) {
  const files = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    sandbox.assertNoSymlinkEscape(full);
    const ext = path.extname(entry.name).toLowerCase();
    if (entry.isFile() && (ext === '.pptx' || ext === '.json' || ext === '.html')) {
      files.push({
        file: sandbox.toRelative(full),
        ext: ext.slice(1),
        bytes: fs.statSync(full).size,
      });
    }
  }
  return files;
}

function verifyPptxZipStructure(pptxPath) {
  const bytes = fs.readFileSync(pptxPath);
  const archive = openZipArchive(bytes);
  const hasCore = archive.has('[Content_Types].xml') && archive.has('ppt/presentation.xml');
  const slideParts = archive.list('ppt/slides/').filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
  return Boolean(hasCore && slideParts.length > 0);
}

function scanExtractedSlidesForPromptInjection(slides, sandbox) {
  const flags = [];
  if (!Array.isArray(slides)) return flags;
  slides.forEach((sl, idx) => {
    const texts = [
      sl.title,
      sl.subtitle,
      sl.kicker,
      sl.text,
      sl.notes,
      ...(Array.isArray(sl.bullets) ? sl.bullets : []),
    ].filter((v) => typeof v === 'string' && v.length > 0);
    for (const t of texts) {
      const check = sandbox.sanitizeUntrustedText(t, { field: `slide_${idx + 1}` });
      if (check.flagged) flags.push(...check.flags);
    }
  });
  return flags;
}

export function createServiceTools() {
  const manifest = loadManifest();
  const schemaByName = new Map(manifest.tools.map((t) => [t.name, t]));

  const mkTool = (name, handler) => {
    const spec = schemaByName.get(name);
    if (!spec) throw new Error(`Tool missing in manifest.json: ${name}`);
    return {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      handler,
    };
  };

  return [
    mkTool('build_presentation_deck', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};

      // Validate path arguments FIRST so traversal fails immediately with E_SANDBOX_VIOLATION
      let resolvedSpecPath = null;
      if (input.spec_path !== undefined) {
        resolvedSpecPath = resolveTenantPath(sandbox, input.spec_path, { allowRoot: true });
      }
      const outDirRel = input.out_dir !== undefined ? input.out_dir : 'out';
      const resolvedOutDir = resolveTenantPath(sandbox, outDirRel, { allowRoot: true });

      // Graceful directory listing when spec_path points to an existing directory (e.g. '.' in MCP smoke check)
      if (resolvedSpecPath && !input.spec && fs.existsSync(resolvedSpecPath) && fs.statSync(resolvedSpecPath).isDirectory()) {
        const files = listDecksInDir(resolvedSpecPath, sandbox);
        return {
          ok: true,
          mode: 'directory_listing',
          directory: sandbox.toRelative(resolvedSpecPath),
          slide_count: 0,
          deck_files: files,
          xml_valid: true,
          warnings: [],
        };
      }

      let specObj = null;
      if (input.spec && typeof input.spec === 'object' && !Array.isArray(input.spec)) {
        specObj = structuredClone(input.spec);
      } else if (resolvedSpecPath) {
        if (!fs.existsSync(resolvedSpecPath)) {
          throw new Error(`DeckSpec file not found: ${input.spec_path}`);
        }
        sandbox.assertNoSymlinkEscape(resolvedSpecPath);
        specObj = JSON.parse(fs.readFileSync(resolvedSpecPath, 'utf8'));
      } else {
        throw new Error('Either spec or spec_path is required to build a presentation deck.');
      }

      if (!specObj || typeof specObj !== 'object' || Array.isArray(specObj)) {
        throw new Error('DeckSpec must be a JSON object.');
      }

      if (specObj.referencePptx !== undefined && specObj.referencePptx !== null && String(specObj.referencePptx).trim() !== '') {
        resolveTenantPath(sandbox, String(specObj.referencePptx), { allowRoot: false });
      }

      const formats = Array.isArray(input.formats) && input.formats.length > 0
        ? input.formats
        : ['pptx', 'html'];
      const wantHandout = formats.includes('handout_md');

      fs.mkdirSync(resolvedOutDir, { recursive: true });
      const built = await buildDeckAsync({
        ...specObj,
        cwd: sandbox.root,
        outputDir: resolvedOutDir,
        overwrite: specObj.overwrite !== undefined ? Boolean(specObj.overwrite) : true,
        handout: wantHandout || specObj.handout === true,
      });

      const xmlValid = built.pptxPath && fs.existsSync(built.pptxPath)
        ? verifyPptxZipStructure(built.pptxPath)
        : false;

      const warnings = (built.quality?.issues || [])
        .filter((i) => i.severity === 'warning')
        .map((i) => ({ slide: i.slide, code: i.code, message: i.message }));

      return {
        ok: true,
        pptx_path: built.pptxPath ? sandbox.toRelative(built.pptxPath) : undefined,
        html_path: built.htmlPath ? sandbox.toRelative(built.htmlPath) : undefined,
        json_path: built.jsonPath ? sandbox.toRelative(built.jsonPath) : undefined,
        ...(built.handoutPath ? { handout_path: sandbox.toRelative(built.handoutPath) } : {}),
        slide_count: Number(built.slideCount ?? 0),
        xml_valid: xmlValid,
        theme: built.theme,
        warnings,
      };
    }),

    mkTool('absorb_or_extract_pptx', async (args, { sandbox }) => {
      const input = args && typeof args === 'object' ? args : {};

      // Validate all path arguments FIRST
      const resolvedPptx = input.pptx_path !== undefined
        ? resolveTenantPath(sandbox, input.pptx_path, { allowRoot: false })
        : null;
      const resolvedOut = input.out_path !== undefined
        ? resolveTenantPath(sandbox, input.out_path, { allowRoot: false })
        : null;
      const resolvedDeckPaths = Array.isArray(input.deck_paths)
        ? input.deck_paths.map((p) => resolveTenantPath(sandbox, p, { allowRoot: false }))
        : [];

      const action = input.action;
      if (!['extract', 'absorb_brand', 'merge', 'audit_brand'].includes(action)) {
        throw new Error(`Unsupported action: ${String(action)}. Expected extract, absorb_brand, merge, or audit_brand.`);
      }

      if (action === 'extract') {
        if (!resolvedPptx) throw new Error('pptx_path is required for action=extract');
        sandbox.assertNoSymlinkEscape(resolvedPptx);
        const extracted = await extractPptxSlides({
          pptxPath: sandbox.toRelative(resolvedPptx),
          cwd: sandbox.root,
        });
        const flags = scanExtractedSlidesForPromptInjection(extracted.slides, sandbox);
        return {
          ok: true,
          action,
          pptx_path: sandbox.toRelative(resolvedPptx),
          slide_count: extracted.slides.length,
          slides: extracted.slides,
          summary: extracted.summary || {},
          prompt_injection_flags: flags,
        };
      }

      if (action === 'absorb_brand') {
        if (!resolvedPptx) throw new Error('pptx_path is required for action=absorb_brand');
        sandbox.assertNoSymlinkEscape(resolvedPptx);
        const absorbed = await absorbPptx({
          pptxPath: sandbox.toRelative(resolvedPptx),
          cwd: sandbox.root,
          extractLogo: true,
          extractMaster: true,
        });
        const kit = buildBrandKitFromAbsorbed(absorbed);
        return {
          ok: true,
          action,
          pptx_path: sandbox.toRelative(resolvedPptx),
          brand_kit: kit,
          recommended_theme: absorbed.recommendedTheme,
          slide_size: absorbed.slideSize,
        };
      }

      if (action === 'merge') {
        if (resolvedDeckPaths.length === 0) {
          throw new Error('deck_paths (non-empty array) is required for action=merge');
        }
        const sources = [];
        for (const absPath of resolvedDeckPaths) {
          sandbox.assertNoSymlinkEscape(absPath);
          const ext = path.extname(absPath).toLowerCase();
          if (ext === '.json') {
            sources.push({ deckPath: sandbox.toRelative(absPath) });
          } else if (ext === '.pptx') {
            const extracted = await extractPptxSlides({
              pptxPath: sandbox.toRelative(absPath),
              cwd: sandbox.root,
            });
            // Materialize temporary project inside .ssp-ppt/merge-stage for lossless mergeDecks
            const stageDir = path.join(sandbox.root, '.ssp-ppt', 'merge-stage');
            fs.mkdirSync(stageDir, { recursive: true });
            const stageBuilt = await buildDeckAsync({
              cwd: sandbox.root,
              outputDir: stageDir,
              fileName: `stage_${path.basename(absPath, '.pptx')}`,
              overwrite: true,
              title: extracted.title || path.basename(absPath, '.pptx'),
              slides: extracted.slides,
              autoUpgrade: false,
              selfRepair: false,
            });
            sources.push({ deckPath: sandbox.toRelative(stageBuilt.jsonPath) });
          } else {
            throw new Error(`Unsupported merge source extension: ${ext}`);
          }
        }

        const outDir = resolvedOut ? path.dirname(resolvedOut) : path.join(sandbox.root, 'out');
        const outName = resolvedOut ? path.basename(resolvedOut, path.extname(resolvedOut)) : 'merged-deck';
        fs.mkdirSync(outDir, { recursive: true });
        const merged = await mergeDecks({
          cwd: sandbox.root,
          sources,
          outputDir: outDir,
          fileName: outName,
          overwrite: true,
          title: input.title || 'Merged Presentation',
        });
        return {
          ok: true,
          action,
          out_path: sandbox.toRelative(merged.pptxPath),
          pptx_path: sandbox.toRelative(merged.pptxPath),
          html_path: sandbox.toRelative(merged.htmlPath),
          slide_count: merged.slideCount,
        };
      }

      if (action === 'audit_brand') {
        if (!resolvedPptx) throw new Error('pptx_path (.json project or .pptx) is required for action=audit_brand');
        sandbox.assertNoSymlinkEscape(resolvedPptx);
        const ext = path.extname(resolvedPptx).toLowerCase();
        let manifestObj;
        if (ext === '.json') {
          manifestObj = readDeckProject({ deckPath: sandbox.toRelative(resolvedPptx), cwd: sandbox.root }).manifest;
        } else {
          const extracted = await extractPptxSlides({ pptxPath: sandbox.toRelative(resolvedPptx), cwd: sandbox.root });
          manifestObj = { slides: extracted.slides, brand: {} };
        }
        const kit = input.brand_kit
          ? normalizeBrandKit(input.brand_kit)
          : (manifestObj.brandKit || loadWorkspaceBrandKit(sandbox.root));
        const issues = auditBrandCompliance(manifestObj, kit);
        return {
          ok: true,
          action,
          audit: {
            compliant: issues.length === 0,
            issue_count: issues.length,
            issues,
          },
        };
      }

      throw new Error(`Unhandled action: ${action}`);
    }),
  ];
}
