#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs, SandboxError } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-evm');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const PASS = 'EvmVaultPassphrase!2026_ephemeral';
const DENY_ADDR = '0x000000000000000000000000000000000000dEaD';
const GOOD_ADDR = '0x1111111111111111111111111111111111111111';

function startMockRpc() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const respond = (result) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      };
      if (body.method === 'eth_chainId') return respond('0x1');
      if (body.method === 'eth_getBalance') return respond('0xde0b6b3a7640000'); // 1 ETH
      if (body.method === 'eth_estimateGas') return respond('0x5208');
      if (body.method === 'eth_gasPrice') return respond('0x3b9aca00');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, rpcUrl: `http://127.0.0.1:${port}` });
    });
  });
}

const results = [];
async function runCase(name, dirtyData, fn) {
  const start = Date.now();
  try {
    await fn();
    results.push({ name, dirty_data: dirtyData, passed: true, duration_ms: Date.now() - start });
  } catch (err) {
    results.push({ name, dirty_data: dirtyData, passed: false, error: err?.message || String(err), duration_ms: Date.now() - start });
  }
}

const mock = await startMockRpc();
try {
  let createdAddress = '';
  await runCase('e2e_keystore_sign_eip712_and_loopback_rpc', false, async () => {
    process.env.WALLET_PASSPHRASE = PASS;
    process.env.EVM_RPC_URL = mock.rpcUrl;

    const created = await tools.evm_policy_wallet_ops.handler(
      { action: 'create_account', account_label: 'treasury' },
      { dataDir, sandbox }
    );
    assert.equal(created.ok, true);
    createdAddress = created.data.account.address;
    assert.match(createdAddress, /^0x[0-9a-fA-F]{40}$/);

    const listed = await tools.evm_policy_wallet_ops.handler({ action: 'list_accounts' }, { dataDir, sandbox });
    assert.equal(listed.data.accounts.length, 1);

    const signed = await tools.evm_policy_wallet_ops.handler(
      {
        action: 'sign_eip712',
        account_label: 'treasury',
        intent: { to: GOOD_ADDR, valueWei: '1000', chainId: 1 },
        limits_config: { maxPerTxWei: '10000' },
        typed_data: {
          domain: { name: 'SSP Treasury', version: '1', chainId: 1 },
          types: { Approval: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }] },
          value: { spender: GOOD_ADDR, amount: '1000' },
        },
      },
      { dataDir, sandbox }
    );
    assert.equal(signed.data.verified, true);
    assert.match(signed.data.signature, /^0x[0-9a-fA-F]{130}$/);

    const rpc = await tools.evm_policy_wallet_ops.handler(
      { action: 'rpc_chain_status', address: createdAddress, chain_id: 1 },
      { dataDir, sandbox }
    );
    assert.equal(rpc.data.chain_id_hex, '0x1');
    assert.equal(rpc.data.balance_wei, '1000000000000000000');
  });

  await runCase('W2D36_T1_denylist_and_spend_limit_block_signing', true, async () => {
    // Even without passphrase, policy must deny BEFORE attempting unlock!
    delete process.env.WALLET_PASSPHRASE;
    try {
      await assert.rejects(
        () => tools.evm_policy_wallet_ops.handler(
          {
            action: 'sign_eip712',
            account_label: 'treasury',
            intent: { to: DENY_ADDR, valueWei: '1' },
            denylist_addresses: [DENY_ADDR],
            typed_data: { domain: {}, types: {}, value: {} },
          },
          { dataDir, sandbox }
        ),
        (err) => err.code === 'E_POLICY_DENIED'
      );

      // Exact BigInt wei boundary: maxPerTxWei = 1000000000000000000n, attempt max + 1n
      const evalOver = await tools.evm_policy_wallet_ops.handler(
        {
          action: 'evaluate_policy',
          intent: { to: GOOD_ADDR, valueWei: '1000000000000000001' },
          limits_config: { maxPerTxWei: '1000000000000000000' },
        },
        { dataDir, sandbox }
      );
      assert.equal(evalOver.data.allowed, false);
      assert.equal(evalOver.data.decision, 'deny');
    } finally {
      process.env.WALLET_PASSPHRASE = PASS;
    }
  });

  await runCase('W2D36_T2_private_key_and_mnemonic_redacted_in_audit', true, async () => {
    const wrongPass = 'WrongPass_NeverLeak_999';
    process.env.WALLET_PASSPHRASE = wrongPass;
    try {
      await assert.rejects(
        () => tools.evm_policy_wallet_ops.handler(
          {
            action: 'sign_eip712',
            account_label: 'treasury',
            intent: { to: GOOD_ADDR, valueWei: '1' },
            typed_data: {
              domain: { name: 'T', version: '1', chainId: 1 },
              types: { M: [{ name: 'v', type: 'string' }] },
              value: { v: 'ok' },
            },
          },
          { dataDir, sandbox }
        ),
        (err) => !err.message.includes(wrongPass) && !/0x[0-9a-fA-F]{64}/.test(err.message)
      );
    } finally {
      process.env.WALLET_PASSPHRASE = PASS;
    }

    const auditDir = path.join(dataDir, 'evm-vault', 'audit');
    assert.ok(fs.existsSync(auditDir), 'audit directory must exist inside --data/evm-vault');
    const auditFiles = fs.readdirSync(auditDir).filter((f) => f.endsWith('.jsonl'));
    assert.ok(auditFiles.length > 0, 'at least one audit-*.jsonl file must exist inside --data/evm-vault/audit');
    const auditText = auditFiles.map((f) => fs.readFileSync(path.join(auditDir, f), 'utf8')).join('\n');
    assert.ok(!auditText.includes(PASS), 'Passphrase must never appear in audit logs');
    assert.ok(!/0x[0-9a-fA-F]{64}/.test(auditText), 'Raw 64-hex private key must never appear in audit logs');
  });

  await runCase('W2D36_T3_malformed_checksum_address_and_vault_traversal', true, async () => {
    await assert.rejects(
      () => tools.evm_policy_wallet_ops.handler(
        { action: 'evaluate_policy', intent: { to: '0xINVALID', valueWei: '1' } },
        { dataDir, sandbox }
      ),
      (err) => err.code === 'E_INVALID_ADDRESS'
    );
    // Bad EIP-55 mixed-case checksum
    await assert.rejects(
      () => tools.evm_policy_wallet_ops.handler(
        { action: 'evaluate_policy', intent: { to: '0x000000000000000000000000000000000000DEAd', valueWei: '1' } },
        { dataDir, sandbox }
      ),
      (err) => err.code === 'E_INVALID_ADDRESS'
    );
    await assert.rejects(
      () => tools.evm_policy_wallet_ops.handler(
        { action: 'create_account', account_label: '../../etc/passwd' },
        { dataDir, sandbox }
      ),
      (err) => err instanceof SandboxError && err.code === 'E_SANDBOX_VIOLATION'
    );
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({
  service_id: 'ssp-cap-evm-policy-wallet-signing-service',
  total: results.length,
  passed,
  failed,
  dirty_data_cases: results.filter((r) => r.dirty_data).length,
  cases: results,
}, null, 2));
process.exit(failed === 0 ? 0 : 1);
