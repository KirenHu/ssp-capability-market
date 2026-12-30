#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTenantSandbox, parseCommonCliArgs } from '../src/lib/sandbox.mjs';
import { createServiceTools } from '../src/service.mjs';

const opts = parseCommonCliArgs(process.argv.slice(2));
const dataDir = opts.dataDir || path.join(process.cwd(), '.tmp-test-aliyun');
fs.mkdirSync(dataDir, { recursive: true });
const sandbox = createTenantSandbox(dataDir);
const tools = Object.fromEntries(createServiceTools().map((t) => [t.name, t]));

const MOCK_AK = 'LTAI5tMockAccessKey001';
const MOCK_SK = 'sk_ephemeral_secret_9988776655';

function startMockBss() {
  const state = { calls: 0, forceSigFail: false, force502: false, lastAction: null };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      state.calls += 1;
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(bodyStr || new URL(req.url, 'http://127.0.0.1').search);
      const action = params.get('Action');
      state.lastAction = action;
      const sig = params.get('Signature');

      if (state.force502) {
        res.writeHead(502, { 'Content-Type': 'text/html' });
        return res.end('<html><body><h1>502 Bad Gateway</h1></body></html>');
      }

      if (state.forceSigFail || !sig) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          Code: 'SignatureDoesNotMatch',
          Message: `invalid sig with secret ${MOCK_SK}`,
          RequestId: 'req-sig-fail-01',
        }));
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (action === 'QueryAccountBalance') {
        return res.end(JSON.stringify({
          Success: true,
          Data: { AvailableAmount: '1250.50', AvailableCashAmount: '1000.00', CreditAmount: '250.50', Currency: 'CNY' },
        }));
      }
      if (action === 'QueryCashCoupons') {
        return res.end(JSON.stringify({
          Success: true,
          Data: { CashCoupon: [{ CashCouponId: 'cp-01', Balance: '100.00', NominalValue: '200.00', Status: 'Available' }] },
        }));
      }
      if (action === 'QueryPrepaidCards') {
        return res.end(JSON.stringify({
          Success: true,
          Data: { PrepaidCard: [{ PrepaidCardId: 'pc-01', Balance: '50.00' }] },
        }));
      }
      if (action === 'QueryBillOverview') {
        return res.end(JSON.stringify({
          Success: true,
          Data: {
            AccountID: '100001',
            BillingCycle: params.get('BillingCycle'),
            Items: { Item: [{ ProductCode: 'ecs', PretaxAmount: 320.5, Currency: 'CNY' }] },
          },
        }));
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Code: 'InvalidAction', Message: `Unknown action ${action}` }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, endpoint: `http://127.0.0.1:${server.address().port}/`, state });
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
    results.push({ name, dirty_data: dirtyData, passed: false, error: err.message, duration_ms: Date.now() - start });
  }
}

const mock = await startMockBss();
try {
  await runCase('e2e_loopback_balance_coupons_bill_and_summary', false, async () => {
    process.env.ALIYUN_ACCESS_KEY_ID = MOCK_AK;
    process.env.ALIYUN_ACCESS_KEY_SECRET = MOCK_SK;
    process.env.ALIYUN_BSS_ENDPOINT = mock.endpoint;

    const bal = await tools.aliyun_bss_billing_query.handler({ action: 'balance' }, { dataDir, sandbox });
    assert.equal(bal.ok, true);
    assert.equal(bal.data.available_amount, '1250.50');
    assert.equal(bal.data.currency, 'CNY');

    const cpn = await tools.aliyun_bss_billing_query.handler({ action: 'coupons' }, { dataDir, sandbox });
    assert.equal(cpn.data.coupon_count, 1);
    assert.equal(cpn.data.prepaid_card_count, 1);

    const bill = await tools.aliyun_bss_billing_query.handler({ action: 'bill_overview', billing_cycle: '2026-03' }, { dataDir, sandbox });
    assert.equal(bill.data.items.length, 1);
    assert.equal(bill.data.items[0].ProductCode, 'ecs');

    const sum = await tools.aliyun_bss_billing_query.handler({ action: 'summary', billing_cycle: '2026-03' }, { dataDir, sandbox });
    assert.equal(sum.data.assets.cards.total_balance, 150);
    assert.equal(sum.data.bill_overview.items.length, 1);
  });

  await runCase('W2D01_T1_sig_failure_and_secret_redaction', true, async () => {
    process.env.ALIYUN_ACCESS_KEY_ID = MOCK_AK;
    process.env.ALIYUN_ACCESS_KEY_SECRET = MOCK_SK;
    mock.state.forceSigFail = true;
    let caught = null;
    try {
      await tools.aliyun_bss_billing_query.handler({ action: 'balance', endpoint: mock.endpoint }, { dataDir, sandbox });
    } catch (err) {
      caught = err;
    } finally {
      mock.state.forceSigFail = false;
    }
    assert.ok(caught, 'Expected SignatureDoesNotMatch error');
    assert.equal(caught.code, 'SignatureDoesNotMatch');
    assert.ok(!caught.message.includes(MOCK_SK), 'Raw AK secret must be redacted');
  });

  await runCase('W2D01_T2_homedir_aliyun_config_disabled', true, async () => {
    const decoyHome = path.join(dataDir, 'decoy-home');
    fs.mkdirSync(path.join(decoyHome, '.aliyun'), { recursive: true });
    fs.writeFileSync(
      path.join(decoyHome, '.aliyun', 'config.json'),
      JSON.stringify({ current: 'default', profiles: [{ name: 'default', mode: 'AK', access_key_id: 'DECOY_AK', access_key_secret: 'DECOY_SK' }] }),
      'utf8'
    );
    const oldHome = process.env.HOME;
    const saved = {};
    for (const k of ['ALIYUN_ACCESS_KEY_ID', 'ALIYUN_ACCESS_KEY_SECRET', 'ALIBABA_CLOUD_ACCESS_KEY_ID', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET', 'ALICLOUD_ACCESS_KEY', 'ALICLOUD_SECRET_KEY']) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.HOME = decoyHome;
    const beforeCalls = mock.state.calls;
    try {
      await assert.rejects(
        () => tools.aliyun_bss_billing_query.handler({ action: 'balance', endpoint: mock.endpoint }, { dataDir, sandbox }),
        (err) => err.code === 'CREDENTIALS_MISSING'
      );
      assert.equal(mock.state.calls, beforeCalls, 'Must not use decoy ~/.aliyun/config.json');
    } finally {
      process.env.HOME = oldHome;
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });

  await runCase('W2D01_T3_invalid_billing_cycle_and_malformed_502', true, async () => {
    process.env.ALIYUN_ACCESS_KEY_ID = MOCK_AK;
    process.env.ALIYUN_ACCESS_KEY_SECRET = MOCK_SK;
    const beforeCalls = mock.state.calls;
    await assert.rejects(
      () => tools.aliyun_bss_billing_query.handler({ action: 'bill_overview', billing_cycle: '2026-13', endpoint: mock.endpoint }, { dataDir, sandbox }),
      (err) => err.code === 'INVALID_BILLING_CYCLE'
    );
    assert.equal(mock.state.calls, beforeCalls, 'Invalid billing_cycle must fail before HTTP');

    mock.state.force502 = true;
    try {
      await assert.rejects(
        () => tools.aliyun_bss_billing_query.handler({ action: 'balance', endpoint: mock.endpoint, max_retries: 0 }, { dataDir, sandbox }),
        (err) => err.status === 502 && err.code === 'HTTP_502'
      );
    } finally {
      mock.state.force502 = false;
    }
  });
} finally {
  mock.server.close();
}

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
console.log(JSON.stringify({ service_id: 'ssp-cap-aliyun-bss-billing-client', total: results.length, passed, failed, dirty_data_cases: results.filter((r) => r.dirty_data).length, cases: results }, null, 2));
process.exit(failed === 0 ? 0 : 1);
