/**
 * SSP Service Adapter for ssp-cap-legal-brief-cite-verify
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { 检查, 出报告 } from './core/check.mjs';
import { 读docx } from './core/docx.mjs';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function readDocumentAuto(absPath) {
  if (/\.docx$/i.test(absPath)) {
    return 读docx(absPath);
  }
  const buf = fs.readFileSync(absPath);
  // Magic ZIP header check even if extension omitted
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return 读docx(absPath);
  }
  return buf.toString('utf8');
}

const ISSUE_CODE_MAP = {
  '无引文': 'UNQUOTED_ASSERTION',
  '引文对不上': 'QUOTE_MISMATCH',
  '引文待核': 'EXTERNAL_QUOTE_UNSUPPLIED',
  '引文过短': 'QUOTE_TOO_SHORT',
  '段号悬空': 'DANGLING_PARAGRAPH_REF',
};

export function createServiceTools() {
  const manifest = loadManifest();
  const spec = manifest.tools[0];

  return [
    {
      name: spec.name,
      description: spec.description,
      inputSchema: spec.input_schema,
      async handler(args, { sandbox }) {
        let briefText = args?.brief_text ?? '';
        let specText = args?.spec_text ?? '';
        let externalText = '';

        if (args?.brief_path) {
          const resolvedBrief = sandbox.resolve(args.brief_path, { mustExist: true, allowRoot: true });
          if (fs.statSync(resolvedBrief).isDirectory()) {
            const files = fs.readdirSync(resolvedBrief).filter((f) => /\.(docx|txt|md)$/i.test(f));
            if (files.length === 0) {
              return {
                passed: true,
                stats: { sentence_count: 0, assertion_count: 0, quoted_count: 0, spec_paragraph_count: 0, issue_count: 0 },
                issues: [],
                report_text: 'No brief files found in directory.',
                prompt_injection_flags: [],
              };
            }
            briefText = readDocumentAuto(path.join(resolvedBrief, files[0]));
          } else {
            briefText = readDocumentAuto(resolvedBrief);
          }
        }

        if (args?.spec_path) {
          const resolvedSpec = sandbox.resolve(args.spec_path, { mustExist: true, allowRoot: false });
          specText = readDocumentAuto(resolvedSpec);
        }

        if (args?.external_notice_path) {
          const resolvedExt = sandbox.resolve(args.external_notice_path, { mustExist: true, allowRoot: false });
          externalText = readDocumentAuto(resolvedExt);
        }

        const minQuote = args?.min_quote_chars === undefined ? 8 : Number(args.min_quote_chars);
        if (!Number.isInteger(minQuote) || minQuote < 1) {
          throw new Error('min_quote_chars must be a positive integer');
        }

        const injectionFlags = [];
        for (const [field, val] of [['brief', briefText], ['spec', specText], ['external', externalText]]) {
          const san = sanitizeUntrustedText(val, { field, maxLength: 500000 });
          if (san.flagged) injectionFlags.push(...san.flags);
        }

        const raw = 检查({
          文书: briefText,
          说明书: specText,
          外部原文: externalText,
          minQuote,
        });
        const reportText = 出报告(raw);
        const issues = raw.问题.map((item) => ({
          code: ISSUE_CODE_MAP[item.级别] || 'CITATION_ISSUE',
          level_zh: item.级别,
          sentence: item.句子,
          quote: item.引文 || null,
          detail: item.说明,
        }));

        return {
          passed: issues.length === 0,
          stats: {
            sentence_count: raw.统计.句数,
            assertion_count: raw.统计.断言句,
            quoted_count: raw.统计.含引文句,
            spec_paragraph_count: raw.统计.段落号数,
            issue_count: raw.统计.问题数,
            by_level_zh: raw.统计.分类,
          },
          issues,
          report_text: reportText,
          prompt_injection_flags: injectionFlags,
        };
      },
    },
  ];
}
