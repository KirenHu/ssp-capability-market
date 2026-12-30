#!/usr/bin/env node
import assert from 'node:assert/strict';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp_test_data');
const sandbox = createTenantSandbox(dataDir);
const tools = new Map(createServiceTools().map((t) => [t.name, t]));
const results = [];

async function runCase(name, dirty_data, fn) {
  try {
    await fn();
    results.push({ name, dirty_data, passed: true });
  } catch (err) {
    results.push({ name, dirty_data, passed: false, error: err?.message || String(err) });
  }
}

async function main() {
  // W2C_S48_T1: cyclic forward-chain rule A->B->A halts at max_steps=25
  await runCase('W2C_S48_T1_cyclic_rule_chain_terminates_at_max_steps', true, async () => {
    const ir = {
      logic_group: 'cycle_test',
      rules: [
        { rule_id: 'A', priority: 10, condition: 'state.get("turn", 0) == 0', actions: [
          { type: 'atom', atom_id: 'math_01', params: { a: "state['count']", b: '1' }, output: 'count' },
          { type: 'assign', output: 'turn', value: '1' },
        ] },
        { rule_id: 'B', priority: 10, condition: 'state.get("turn", 0) == 1', actions: [
          { type: 'atom', atom_id: 'math_01', params: { a: "state['count']", b: '1' }, output: 'count' },
          { type: 'assign', output: 'turn', value: '0' },
        ] },
      ],
    };
    const res = await tools.get('evaluate_forward_chain_rules').handler(
      { ir, facts: { count: 0, turn: 0 }, max_steps: 25 },
      { dataDir: sandbox.root, sandbox }
    );
    assert.equal(res.iterations, 25);
    assert.equal(res.stopped_reason, 'max_iter');
    assert.equal(res.final_state.count, 25);
  });

  // W2C_S48_T2: unknown atom & division by zero return structured error
  await runCase('W2C_S48_T2_unknown_atom_and_div_by_zero', true, async () => {
    const badAtomIr = {
      logic_group: 'bad_atom',
      rules: [{ rule_id: 'R1', priority: 10, condition: 'True', actions: [{ type: 'atom', atom_id: 'nonexistent_op_xyz', params: {}, output: 'z' }] }],
    };
    const r1 = await tools.get('evaluate_forward_chain_rules').handler({ ir: badAtomIr, facts: { a: 1 } }, { dataDir: sandbox.root, sandbox });
    assert.equal(r1.ok, false);
    assert.equal(r1.error.code, 'E_UNKNOWN_ATOM');

    const divZeroIr = {
      logic_group: 'div_zero',
      rules: [{ rule_id: 'R1', priority: 10, condition: 'state.get("a", 0) > 0', actions: [{ type: 'atom', atom_id: 'math_04', params: { a: "state['a']", b: "state['b']" }, output: 'q' }] }],
    };
    const r2 = await tools.get('evaluate_forward_chain_rules').handler({ ir: divZeroIr, facts: { a: 10, b: 0 } }, { dataDir: sandbox.root, sandbox });
    assert.equal(r2.ok, false);
    assert.ok(r2.error && r2.error.code);
  });

  // W2C_S48_T3: prototype pollution facts keys blocked
  await runCase('W2C_S48_T3_prototype_pollution_fact_keys_blocked', true, async () => {
    const ir = {
      logic_group: 'proto_safe',
      rules: [{ rule_id: 'R1', priority: 10, condition: 'state.get("a", 0) == 10', actions: [{ type: 'assign', output: 'ok', value: 'True' }] }],
    };
    const facts = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"a":10}');
    const res = await tools.get('evaluate_forward_chain_rules').handler({ ir, facts }, { dataDir: sandbox.root, sandbox });
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).x, undefined);
    assert.equal(res.final_state.ok, true);
  });

  // W2C_S48_T4: multi-step deterministic pricing/discount/eligibility chain
  await runCase('W2C_S48_T4_multi_step_chained_inference_trace', false, async () => {
    const atoms = await tools.get('list_rule_engine_atoms').handler({}, { dataDir: sandbox.root, sandbox });
    assert.equal(atoms.total_atoms, 171);

    const ir = {
      logic_group: 'pricing_chain',
      rules: [
        { rule_id: 'R1_subtotal', priority: 10, condition: 'state.get("subtotal") is None', actions: [{ type: 'atom', atom_id: 'math_03', params: { a: "state['price']", b: "state['qty']" }, output: 'subtotal' }] },
        { rule_id: 'R2_discount', priority: 20, condition: 'state.get("subtotal", 0) >= 1000 and state.get("discount") is None', actions: [{ type: 'atom', atom_id: 'math_03', params: { a: "state['subtotal']", b: '0.1' }, output: 'discount' }] },
        { rule_id: 'R3_final', priority: 30, condition: 'state.get("discount") is not None and state.get("payable") is None', actions: [{ type: 'atom', atom_id: 'math_02', params: { a: "state['subtotal']", b: "state['discount']" }, output: 'payable' }] },
      ],
    };
    const rA = await tools.get('evaluate_forward_chain_rules').handler({ ir, facts: { price: 250, qty: 5 } }, { dataDir: sandbox.root, sandbox });
    const rB = await tools.get('evaluate_forward_chain_rules').handler({ ir, facts: { price: 250, qty: 5 } }, { dataDir: sandbox.root, sandbox });
    assert.equal(rA.final_state.subtotal, 1250);
    assert.equal(rA.final_state.discount, 125);
    assert.equal(rA.final_state.payable, 1125);
    assert.equal(rA.fires, 3);
    assert.equal(JSON.stringify(rA), JSON.stringify(rB));
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;
  console.log(JSON.stringify({ service_id: 'ssp-cap-forward-chain-rule-engine', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
