/**
 * SSP Service Adapter for ssp-cap-corporate-travel-recon
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runThreeWayReconciliation } from './core/reconciler.mjs';
import { reconcileTravelClaimsV2 } from './core/v2-domain-ops.js';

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

function readCsvFileSandboxed(sandbox, relPath) {
    const abs = sandbox.resolve(relPath, { mustExist: true, allowRoot: false });
    sandbox.assertNoSymlinkEscape(abs);
    return fs.readFileSync(abs, 'utf8');
}

function scanPromptInjections(trips, sandbox) {
    const flags = [];
    for (const t of trips) {
        for (const field of ['employee', 'origin', 'destination', 'trip_id']) {
            if (typeof t[field] === 'string' && t[field].length > 0) {
                const res = sandbox.sanitizeUntrustedText(t[field], { field });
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
        mkTool('reconcile_corporate_travel', async (args, { dataDir, sandbox }) => {
            const input = args && typeof args === 'object' ? args : {};
            guardAnyPathArgs(input, sandbox);

            let tripsCsv = typeof input.trips_csv === 'string' ? input.trips_csv : '';
            let invoicesCsv = typeof input.invoices_csv === 'string' ? input.invoices_csv : '';
            let cardsCsv = typeof input.cards_csv === 'string' ? input.cards_csv : '';

            if (typeof input.trips_path === 'string' && input.trips_path.trim() !== '') {
                const resolved = sandbox.resolve(input.trips_path, { mustExist: true, allowRoot: true });
                const st = fs.statSync(resolved);
                if (st.isDirectory()) {
                    const defaultTrips = path.join(resolved, 'trips.csv');
                    const defaultInvs = path.join(resolved, 'invoices.csv');
                    const defaultCards = path.join(resolved, 'cards.csv');
                    if (!fs.existsSync(defaultTrips) && !tripsCsv && !invoicesCsv && !cardsCsv) {
                        return {
                            directory: sandbox.toRelative(resolved),
                            ingest: { trips: 0, invoices: 0, cards: 0, skipped: 0, duplicate_trips: 0, issues: [] },
                            match: { matched: 0, exceptions: 0, duplicate_trips: 0, records: [] },
                            duplicates: [],
                            reuse: { invoice_reuse: [], card_reuse: [] },
                            policy: { checked: 0, violations: [] },
                            prompt_injection_flags: [],
                        };
                    }
                    if (fs.existsSync(defaultTrips) && !tripsCsv) {
                        sandbox.assertNoSymlinkEscape(defaultTrips);
                        tripsCsv = fs.readFileSync(defaultTrips, 'utf8');
                    }
                    if (fs.existsSync(defaultInvs) && !invoicesCsv && !input.invoices_path) {
                        sandbox.assertNoSymlinkEscape(defaultInvs);
                        invoicesCsv = fs.readFileSync(defaultInvs, 'utf8');
                    }
                    if (fs.existsSync(defaultCards) && !cardsCsv && !input.cards_path) {
                        sandbox.assertNoSymlinkEscape(defaultCards);
                        cardsCsv = fs.readFileSync(defaultCards, 'utf8');
                    }
                } else {
                    tripsCsv = readCsvFileSandboxed(sandbox, input.trips_path);
                }
            }
            if (typeof input.invoices_path === 'string' && input.invoices_path.trim() !== '') {
                invoicesCsv = readCsvFileSandboxed(sandbox, input.invoices_path);
            }
            if (typeof input.cards_path === 'string' && input.cards_path.trim() !== '') {
                cardsCsv = readCsvFileSandboxed(sandbox, input.cards_path);
            }

            const result = await runThreeWayReconciliation({
                dataDir,
                tripsCsv,
                invoicesCsv,
                cardsCsv,
                maxOrderCents: input.max_order_cents,
                requireInvoice: input.require_invoice ?? true,
                dailyCapCents: input.daily_cap_cents,
                exportFilename: input.export_filename,
                resetState: input.reset_state ?? true,
            });

            const promptFlags = scanPromptInjections(result.tripsParsed, sandbox);

            return {
                ingest: result.ingest,
                match: result.match,
                duplicates: result.duplicates,
                reuse: result.reuse,
                policy: result.policy,
                ...(result.daily_limit ? { daily_limit: result.daily_limit } : {}),
                ...(result.exportPathAbs ? { export_path: sandbox.toRelative(result.exportPathAbs) } : {}),
                prompt_injection_flags: promptFlags,
            };
        }),

        mkTool('check_travel_policy_claims', async (args, { sandbox }) => {
            const input = args && typeof args === 'object' ? args : {};
            guardAnyPathArgs(input, sandbox);
            const res = reconcileTravelClaimsV2(input.claims, input.snapshot, input.as_of_date);
            const flags = [];
            for (const c of Array.isArray(input.claims) ? input.claims : []) {
                for (const field of ['claimId', 'category']) {
                    if (typeof c?.[field] === 'string') {
                        const r = sandbox.sanitizeUntrustedText(c[field], { field });
                        if (r.flagged) flags.push(...r.flags);
                    }
                }
            }
            return {
                ...res,
                prompt_injection_flags: flags,
            };
        }),
    ];
}
