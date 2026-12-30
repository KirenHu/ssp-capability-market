/**
 * SSP Service Adapter for ssp-cap-procurement-rfq-compare
 */
import fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    compareQuotes,
    FX_NOTE,
    ingestQuotes,
    MemoryQuoteTable,
    parseQuotesCsv,
    toComparisonCsv,
} from './core/rfq.js';
import { safeExportPath } from './core/safe-path.js';
import { compareRfqQuotesV2 } from './core/v2-domain-ops.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
    return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function guardAnyPathArgs(args, sandbox) {
    if (!args || typeof args !== 'object') return;
    for (const [k, v] of Object.entries(args)) {
        if (typeof v === 'string' && v.length > 0 && /(?:path|dir|file|folder)/i.test(k) && k !== 'export_filename') {
            sandbox.resolve(v, { mustExist: false, allowRoot: true });
        }
    }
}

function collectPromptInjectionFlags(items, sandbox) {
    const flags = [];
    for (const item of items) {
        for (const field of ['supplier', 'material', 'note', 'vendorId']) {
            if (item && typeof item[field] === 'string' && item[field].length > 0) {
                const res = sandbox.sanitizeUntrustedText(item[field], { field });
                if (res.flagged) flags.push(...res.flags);
            }
        }
    }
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
        mkTool('compare_rfq_quotes', async (args, { dataDir, sandbox }) => {
            const input = args && typeof args === 'object' ? args : {};
            guardAnyPathArgs(input, sandbox);

            const rawQuotes = [];
            if (typeof input.quotes_csv_path === 'string' && input.quotes_csv_path.trim() !== '') {
                const resolved = sandbox.resolve(input.quotes_csv_path, { mustExist: true, allowRoot: true });
                const st = fs.statSync(resolved);
                if (st.isDirectory()) {
                    const csvFiles = fs
                        .readdirSync(resolved, { withFileTypes: true })
                        .filter((e) => !e.isDirectory() && e.name.toLowerCase().endsWith('.csv'))
                        .map((e) => path.join(resolved, e.name))
                        .sort();
                    if (csvFiles.length === 0) {
                        return {
                            directory: sandbox.toRelative(resolved),
                            fx_note: FX_NOTE,
                            summary: {
                                materials: 0,
                                quotes: 0,
                                suppliers: 0,
                                currencies: [],
                                below_cost: 0,
                                over_budget: 0,
                                expired: 0,
                            },
                            materials: [],
                            warnings: ['No quote CSV files found in directory'],
                            prompt_injection_flags: [],
                        };
                    }
                    for (const f of csvFiles) {
                        sandbox.assertNoSymlinkEscape(f);
                        rawQuotes.push(...parseQuotesCsv(fs.readFileSync(f, 'utf8')));
                    }
                } else {
                    sandbox.assertNoSymlinkEscape(resolved);
                    if (resolved.toLowerCase().endsWith('.json')) {
                        const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
                        if (Array.isArray(parsed)) rawQuotes.push(...parsed);
                        else if (parsed && Array.isArray(parsed.quotes)) rawQuotes.push(...parsed.quotes);
                    } else {
                        rawQuotes.push(...parseQuotesCsv(fs.readFileSync(resolved, 'utf8')));
                    }
                }
            }

            if (typeof input.quotes_csv === 'string' && input.quotes_csv.trim() !== '') {
                rawQuotes.push(...parseQuotesCsv(input.quotes_csv));
            }
            if (Array.isArray(input.quotes)) {
                rawQuotes.push(...input.quotes);
            }

            const table = new MemoryQuoteTable();
            const ingested = await ingestQuotes(table, rawQuotes);
            const compared = compareQuotes(ingested.quotes, {
                as_of: input.as_of,
                fx_rates: input.fx_rates,
                cost_lines: input.cost_lines,
                budgets: input.budgets,
            });
            const csvReport = toComparisonCsv(compared);
            const promptFlags = collectPromptInjectionFlags(ingested.quotes, sandbox);

            let exportRelPath;
            if (typeof input.export_filename === 'string' && input.export_filename.length > 0) {
                const exportDir = path.join(dataDir, 'exports');
                const absExport = await safeExportPath(exportDir, input.export_filename);
                await writeFile(absExport, csvReport, 'utf8');
                exportRelPath = sandbox.toRelative(absExport);
            }

            return {
                as_of: compared.as_of,
                fx: compared.fx,
                fx_note: FX_NOTE,
                summary: compared.summary,
                materials: compared.materials,
                csv_report: csvReport,
                ...(exportRelPath ? { export_path: exportRelPath } : {}),
                prompt_injection_flags: promptFlags,
            };
        }),

        mkTool('score_rfq_weighted_v2', async (args, { sandbox }) => {
            const input = args && typeof args === 'object' ? args : {};
            guardAnyPathArgs(input, sandbox);
            const res = compareRfqQuotesV2(input.quotes, input.snapshot, input.as_of_date);
            const promptFlags = collectPromptInjectionFlags(Array.isArray(input.quotes) ? input.quotes : [], sandbox);
            return {
                ...res,
                prompt_injection_flags: promptFlags,
            };
        }),
    ];
}
