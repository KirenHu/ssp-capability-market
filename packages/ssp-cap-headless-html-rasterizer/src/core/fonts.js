import fs from 'node:fs';
import path from 'node:path';

function systemCandidates() {
  return [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  ];
}

function familyOf(file) {
  const base = path.basename(file).toLowerCase();
  if (base.startsWith('notosanscjk') || base.startsWith('noto')) return 'Noto Sans CJK SC';
  if (base.startsWith('dejavu')) return 'DejaVu Sans';
  return path.basename(file, path.extname(file));
}

function weightOf(file) {
  return /bd|bold|semibold/i.test(path.basename(file)) ? 700 : 400;
}

export function resolveFonts(configured, sandbox) {
  const explicit = Array.isArray(configured) ? configured.filter((e) => typeof e === 'string' && e.trim()) : [];
  const env = typeof process.env.SSP_HTML_RASTER_FONTS === 'string'
    ? process.env.SSP_HTML_RASTER_FONTS.split(';').map((e) => e.trim()).filter(Boolean)
    : [];

  const resolvedFiles = [];
  if (explicit.length > 0) {
    for (const entry of explicit) {
      if (!sandbox) {
        const err = new Error('Sandbox required for caller-supplied font_files');
        err.code = 'E_SANDBOX_VIOLATION';
        throw err;
      }
      // Strictly resolve inside --data sandbox (throws E_SANDBOX_VIOLATION on traversal/escape)
      const abs = sandbox.resolve(entry, { mustExist: true, allowRoot: false });
      resolvedFiles.push(abs);
    }
  } else if (env.length > 0) {
    for (const entry of env) {
      const abs = path.resolve(entry);
      if (abs.startsWith('/usr/share/fonts/') && fs.existsSync(abs)) {
        resolvedFiles.push(abs);
      } else if (sandbox) {
        resolvedFiles.push(sandbox.resolve(entry, { mustExist: true, allowRoot: false }));
      }
    }
  } else {
    for (const cand of systemCandidates()) {
      if (fs.existsSync(cand)) resolvedFiles.push(cand);
    }
  }

  const out = [];
  for (const file of resolvedFiles) {
    try {
      out.push({
        name: familyOf(file),
        data: fs.readFileSync(file),
        weight: weightOf(file),
        style: 'normal',
      });
    } catch {
      // Skip unreadable system fallback font
    }
  }
  return out;
}
