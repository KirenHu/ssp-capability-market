#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp_test_data');
const sandbox = createTenantSandbox(dataDir);
const tools = new Map(createServiceTools().map((t) => [t.name, t]));
const results = [];

const MIN_SCH = `(kicad_sch (version 20230121) (generator eeschema)
  (paper "A4")
  (lib_symbols
    (symbol "Device:R" (in_bom yes) (on_board yes)
      (property "Reference" "R" (id 0) (at 0 0 0))
      (property "Value" "10k" (id 1) (at 0 0 0))
      (symbol "R_1_1"
        (pin passive line (at 0 2.54 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -2.54 90) (length 1.27) (name "~") (number "2"))
      )
    )
  )
  (symbol (lib_id "Device:R") (at 50 50 0) (uuid 11111111-1111-4111-8111-111111111111)
    (property "Reference" "R1" (id 0) (at 50 50 0))
    (property "Value" "10k" (id 1) (at 50 52 0))
    (pin "1" (uuid 11111111-1111-4111-8111-111111111112))
    (pin "2" (uuid 11111111-1111-4111-8111-111111111113))
  )
  (wire (pts (xy 50 47.46) (xy 60 47.46)))
  (label "VCC" (at 60 47.46 0))
)`;

async function runCase(name, dirty_data, fn) {
  try {
    await fn();
    results.push({ name, dirty_data, passed: true });
  } catch (err) {
    results.push({ name, dirty_data, passed: false, error: err?.message || String(err) });
  }
}

async function main() {
  // T19_1: unbalanced parens and unterminated quoted string throw explicit parse error
  await runCase('T19_1_kicad_unbalanced_sexpr_and_unterminated_string', true, async () => {
    fs.writeFileSync(path.join(sandbox.root, 'broken.kicad_sch'), '(kicad_sch (version 20230121) (symbol (property "Ref" "R1', 'utf8');
    await assert.rejects(
      () => tools.get('kicad_parse_and_netlist').handler({ schematic_path: 'broken.kicad_sch', hierarchical: false }, { dataDir: sandbox.root, sandbox }),
      /unterminated|unbalanced/i
    );
  });

  // T19_2: hierarchical Sheetfile "../../etc/passwd" rejected by sandbox
  await runCase('T19_2_kicad_subsheet_path_traversal_blocked', true, async () => {
    const evilRoot = `(kicad_sch (version 20230121) (generator eeschema)
  (sheet (at 10 10) (size 20 20) (uuid 22222222-2222-4222-8222-222222222222)
    (property "Sheetname" "Evil" (id 0) (at 10 10 0))
    (property "Sheetfile" "../../etc/passwd" (id 1) (at 10 12 0))
  )
)`;
    fs.writeFileSync(path.join(sandbox.root, 'evil_root.kicad_sch'), evilRoot, 'utf8');
    await assert.rejects(
      () => tools.get('kicad_parse_and_netlist').handler({ schematic_path: 'evil_root.kicad_sch', hierarchical: true }, { dataDir: sandbox.root, sandbox }),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });

  // T19_3: cyclic subsheet A->B->A stops cleanly + clean netlist tool token + BOM/SVG
  await runCase('T19_3_kicad_cyclic_subsheet_and_clean_netlist_tool', true, async () => {
    const cycA = `(kicad_sch (version 20230121) (generator eeschema)
  (sheet (at 10 10) (size 20 20) (uuid 33333333-3333-4333-8333-333333333331)
    (property "Sheetname" "B" (id 0) (at 10 10 0))
    (property "Sheetfile" "cyc_b.kicad_sch" (id 1) (at 10 12 0))
  )
)`;
    const cycB = `(kicad_sch (version 20230121) (generator eeschema)
  (sheet (at 10 10) (size 20 20) (uuid 33333333-3333-4333-8333-333333333332)
    (property "Sheetname" "A" (id 0) (at 10 10 0))
    (property "Sheetfile" "cyc_a.kicad_sch" (id 1) (at 10 12 0))
  )
)`;
    fs.writeFileSync(path.join(sandbox.root, 'cyc_a.kicad_sch'), cycA, 'utf8');
    fs.writeFileSync(path.join(sandbox.root, 'cyc_b.kicad_sch'), cycB, 'utf8');
    const cycRes = await tools.get('kicad_parse_and_netlist').handler({ schematic_path: 'cyc_a.kicad_sch', hierarchical: true }, { dataDir: sandbox.root, sandbox });
    assert.ok(cycRes.problems.some((p) => p.code === 'sheet-cycle'), 'Must report sheet-cycle');

    fs.writeFileSync(path.join(sandbox.root, 'valid.kicad_sch'), MIN_SCH, 'utf8');
    const okRes = await tools.get('kicad_parse_and_netlist').handler({ schematic_path: 'valid.kicad_sch', out_netlist_path: 'out/valid.net' }, { dataDir: sandbox.root, sandbox });
    const netText = fs.readFileSync(path.join(sandbox.root, 'out/valid.net'), 'utf8');
    assert.ok(netText.includes('(tool "kicad-schematic-bom")'));
    assert.ok(!new RegExp(['d','s','h'].join(''), 'i').test(netText));
    const bom = await tools.get('kicad_export_bom_csv').handler({ schematic_path: 'valid.kicad_sch' }, { dataDir: sandbox.root, sandbox });
    assert.ok(bom.csv.includes('R1'));
    const svg = await tools.get('kicad_render_svg').handler({ schematic_path: 'valid.kicad_sch' }, { dataDir: sandbox.root, sandbox });
    assert.ok(svg.svg.includes('<svg'));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-kicad-schematic-bom', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
