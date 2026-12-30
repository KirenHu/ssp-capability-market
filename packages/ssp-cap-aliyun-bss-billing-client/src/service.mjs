import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrustedText } from './lib/sandbox.mjs';
import { resolveCredential } from './core/lib/auth.mjs';
import { BSS_API_VERSION, BSS_ENDPOINT, fetchBillingAssets } from './core/lib/billing-assets.mjs';
import { QuotaToolError } from './core/lib/errors.mjs';
import { callRpc, validateBssEndpoint } from './core/lib/rpc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function validateBillingCycle(cycle) {
  if (typeof cycle !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(cycle.trim())) {
    throw new QuotaToolError(`非法账期格式：${String(cycle ?? '')}（必须为 YYYY-MM 且月份在 01-12）`, {
      code: 'INVALID_BILLING_CYCLE',
    });
  }
  return cycle.trim();
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'aliyun_bss_billing_query',
      description: map.aliyun_bss_billing_query.description,
      inputSchema: map.aliyun_bss_billing_query.input_schema,
      async handler(input = {}, ctx) {
        if (typeof input.path === 'string' && input.path.length > 0) {
          ctx.sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const endpoint = validateBssEndpoint(input.endpoint || process.env.ALIYUN_BSS_ENDPOINT || BSS_ENDPOINT);
        const action = input.action;
        if (!action) {
          let configured = false;
          try {
            await resolveCredential({ env: process.env });
            configured = true;
          } catch {
            configured = false;
          }
          return {
            ok: true,
            action: 'status',
            data: { configured, endpoint, homedir_config_disabled: true },
          };
        }

        if (action === 'bill_overview') {
          validateBillingCycle(input.billing_cycle);
        } else if (action === 'summary' && input.billing_cycle !== undefined) {
          validateBillingCycle(input.billing_cycle);
        }

        const credential = await resolveCredential({ env: process.env });
        const maxRetries = Number.isInteger(input.max_retries) ? input.max_retries : 1;
        let data;

        if (action === 'balance') {
          const res = await callRpc({
            action: 'QueryAccountBalance',
            version: BSS_API_VERSION,
            credential,
            endpoint,
            maxRetries,
          });
          data = {
            currency: res.Data?.Currency ?? null,
            available_amount: res.Data?.AvailableAmount ?? null,
            available_cash_amount: res.Data?.AvailableCashAmount ?? null,
            credit_amount: res.Data?.CreditAmount ?? null,
            mybank_credit_amount: res.Data?.MybankCreditAmount ?? null,
          };
        } else if (action === 'coupons') {
          const [coupons, prepaid] = await Promise.all([
            callRpc({ action: 'QueryCashCoupons', version: BSS_API_VERSION, params: { EffectiveOrNot: true }, credential, endpoint, maxRetries }),
            callRpc({ action: 'QueryPrepaidCards', version: BSS_API_VERSION, params: { EffectiveOrNot: true }, credential, endpoint, maxRetries }),
          ]);
          const couponList = Array.isArray(coupons.Data?.CashCoupon) ? coupons.Data.CashCoupon : (coupons.Data?.CashCoupon ? [coupons.Data.CashCoupon] : []);
          const cardList = Array.isArray(prepaid.Data?.PrepaidCard) ? prepaid.Data.PrepaidCard : (prepaid.Data?.PrepaidCard ? [prepaid.Data.PrepaidCard] : []);
          data = {
            cash_coupons: couponList,
            prepaid_cards: cardList,
            coupon_count: couponList.length,
            prepaid_card_count: cardList.length,
          };
        } else if (action === 'bill_overview') {
          const billingCycle = validateBillingCycle(input.billing_cycle);
          const res = await callRpc({
            action: 'QueryBillOverview',
            version: BSS_API_VERSION,
            params: { BillingCycle: billingCycle },
            credential,
            endpoint,
            maxRetries,
          });
          data = {
            billing_cycle: billingCycle,
            account_id: res.Data?.AccountID ?? null,
            items: Array.isArray(res.Data?.Items?.Item) ? res.Data.Items.Item : [],
          };
        } else if (action === 'summary') {
          const assets = await fetchBillingAssets({ credential, endpoint });
          let billOverview = null;
          if (input.billing_cycle) {
            const billingCycle = validateBillingCycle(input.billing_cycle);
            const res = await callRpc({
              action: 'QueryBillOverview',
              version: BSS_API_VERSION,
              params: { BillingCycle: billingCycle },
              credential,
              endpoint,
              maxRetries,
            });
            billOverview = { billing_cycle: billingCycle, items: Array.isArray(res.Data?.Items?.Item) ? res.Data.Items.Item : [] };
          }
          data = { assets: assets.assets, ...(billOverview ? { bill_overview: billOverview } : {}) };
        } else {
          throw new QuotaToolError(`未知查询动作：${action}`, { code: 'INVALID_ACTION' });
        }

        const pi = sanitizeUntrustedText(JSON.stringify(data));
        return {
          ok: true,
          action,
          data,
          ...(pi.flagged ? { prompt_injection_flags: pi.flags } : {}),
        };
      },
    },
  ];
}
