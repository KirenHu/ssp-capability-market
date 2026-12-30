import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SandboxError, sanitizeUntrustedText } from './lib/sandbox.mjs';
import {
  WalletVault,
  evaluatePolicy,
  signTypedData,
  verifyEip712,
  JsonRpcChainProvider,
  redactHexLike,
} from './core/lib/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '..');
const _vreq = createRequire(new URL('../vendor/_anchor.cjs', import.meta.url));
const { getAddress } = _vreq('ethers');

export function loadManifest() {
  return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'manifest.json'), 'utf8'));
}

function assertSafeAccountLabel(label) {
  if (label == null) return undefined;
  const s = String(label);
  if (s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new SandboxError('E_SANDBOX_VIOLATION', `Illegal account_label escaping vault sandbox: ${s}`);
  }
  return s.trim();
}

function sanitizeSecretError(err, secrets = []) {
  let msg = err instanceof Error ? err.message : String(err);
  msg = redactHexLike(msg);
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) msg = msg.split(s).join('[REDACTED]');
  }
  const out = new Error(msg);
  out.code = err?.code || 'E_WALLET_ERROR';
  return out;
}

function validateEvmAddress(raw, label = 'address') {
  const s = String(raw ?? '').trim();
  try {
    return getAddress(s);
  } catch {
    const err = new Error(`Invalid EVM address or bad EIP-55 checksum for ${label}: ${s}`);
    err.code = 'E_INVALID_ADDRESS';
    throw err;
  }
}

function evaluateTxPolicy(vault, input) {
  const intent = input.intent && typeof input.intent === 'object' ? input.intent : {};
  const reasons = [];
  let normalizedTo = null;
  if (intent.to !== undefined && intent.to !== null && intent.to !== '') {
    normalizedTo = validateEvmAddress(intent.to, 'intent.to');
  }

  const denySet = new Set(
    (Array.isArray(input.denylist_addresses) ? input.denylist_addresses : []).map((a) => String(a).toLowerCase())
  );
  if (normalizedTo && denySet.has(normalizedTo.toLowerCase())) {
    reasons.push(`Recipient ${normalizedTo} is on denylist`);
  }

  let valueWei = 0n;
  if (intent.valueWei !== undefined && intent.valueWei !== null) {
    try {
      valueWei = BigInt(intent.valueWei);
    } catch {
      const err = new Error('intent.valueWei must be a valid integer wei string');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
    if (valueWei < 0n) {
      const err = new Error('intent.valueWei cannot be negative');
      err.code = 'E_INVALID_INPUT';
      throw err;
    }
  }

  const limitsCfg = input.limits_config && typeof input.limits_config === 'object' ? input.limits_config : {};
  if (limitsCfg.maxPerTxWei !== undefined && limitsCfg.maxPerTxWei !== null) {
    const maxPerTxWei = BigInt(limitsCfg.maxPerTxWei);
    if (valueWei > maxPerTxWei) {
      reasons.push(`Transaction value ${valueWei.toString()} wei exceeds maxPerTxWei ${maxPerTxWei.toString()} wei`);
    }
  }

  const req = {
    kind: intent.kind || 'transaction',
    chainId: Number(intent.chainId ?? input.chain_id ?? 1),
    to: normalizedTo || undefined,
    value: valueWei,
    data: intent.data || '0x',
  };
  const policyRes = evaluatePolicy(vault.policy, req, 0n);
  if (policyRes.decision === 'deny') {
    reasons.push(policyRes.reason || 'Denied by vault policy');
  }

  const blocked = reasons.length > 0;
  return {
    allowed: !blocked,
    decision: blocked ? 'deny' : policyRes.decision,
    reasons,
    value_wei: valueWei.toString(),
    recipient: normalizedTo,
    policy_summary: policyRes.summary,
  };
}

export function createServiceTools() {
  const manifest = loadManifest();
  const map = Object.fromEntries(manifest.tools.map((t) => [t.name, t]));

  return [
    {
      name: 'evm_policy_wallet_ops',
      description: map.evm_policy_wallet_ops.description,
      inputSchema: map.evm_policy_wallet_ops.input_schema,
      async handler(input = {}, ctx) {
        const { sandbox, dataDir } = ctx;
        if (typeof input.path === 'string' && input.path.length > 0) {
          sandbox.resolve(input.path, { mustExist: false, allowRoot: true });
        }
        const safeLabel = assertSafeAccountLabel(input.account_label);

        const vaultDir = path.join(dataDir, 'evm-vault');
        const action = input.action;
        if (!action) {
          return {
            ok: true,
            action: 'status',
            data: {
              vault_dir: 'evm-vault',
              passphrase_configured: Boolean(process.env.WALLET_PASSPHRASE),
              sandbox_root_ready: true,
            },
          };
        }

        const passphrase = process.env.WALLET_PASSPHRASE || '';
        const vault = await WalletVault.open({ directory: vaultDir });

        try {
          let data;
          if (action === 'create_account') {
            if (!passphrase) {
              const err = new Error('WALLET_PASSPHRASE env var is required to create an encrypted account');
              err.code = 'E_MISSING_CREDENTIAL';
              throw err;
            }
            const created = await vault.createAccount({ label: safeLabel || 'Primary' }, passphrase);
            data = {
              account: {
                id: created.meta.id,
                label: created.meta.label,
                address: created.meta.address,
                derivationPath: created.meta.derivationPath,
                createdAt: created.meta.createdAt,
              },
            };
          } else if (action === 'list_accounts') {
            data = { accounts: vault.listAccounts() };
          } else if (action === 'evaluate_policy') {
            data = evaluateTxPolicy(vault, input);
          } else if (action === 'sign_eip712') {
            const evalRes = evaluateTxPolicy(vault, input);
            if (!evalRes.allowed) {
              await vault.auditAppend('sign.denied', { reasons: evalRes.reasons, recipient: evalRes.recipient }, [passphrase]);
              const err = new Error(`Policy blocked signing: ${evalRes.reasons.join('; ')}`);
              err.code = 'E_POLICY_DENIED';
              throw err;
            }
            if (!passphrase) {
              const err = new Error('WALLET_PASSPHRASE env var is required to unlock keystore');
              err.code = 'E_MISSING_CREDENTIAL';
              throw err;
            }
            if (!input.typed_data || typeof input.typed_data !== 'object') {
              const err = new Error('typed_data ({ domain, types, value }) is required');
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            await vault.unlock(passphrase);
            const selector = safeLabel || vault.listAccounts()[0]?.id;
            if (!selector) {
              const err = new Error('No account exists in vault');
              err.code = 'E_NOT_FOUND';
              throw err;
            }
            const unlocked = await vault.unlockedAccount(selector);
            const wallet = unlocked.wallet;
            try {
              const { domain, types, value } = input.typed_data;
              const signed = await signTypedData(wallet, domain, types, value);
              const sigHex = typeof signed === 'string' ? signed : signed.signature;
              const recovered = verifyEip712(domain, types, value, sigHex);
              await vault.auditAppend('sign.eip712', { accountId: unlocked.meta.id, address: unlocked.meta.address }, [passphrase, wallet.privateKey]);
              data = {
                address: unlocked.meta.address,
                signature: sigHex,
                recovered,
                verified: recovered.toLowerCase() === unlocked.meta.address.toLowerCase(),
              };
            } finally {
              unlocked.zeroize();
            }
          } else if (action === 'rpc_chain_status') {
            const rpcUrl = input.rpc_url || process.env.EVM_RPC_URL;
            if (!rpcUrl) {
              const err = new Error('rpc_url or EVM_RPC_URL is required');
              err.code = 'E_INVALID_INPUT';
              throw err;
            }
            const chainId = Number(input.chain_id ?? 1);
            const provider = new JsonRpcChainProvider(chainId, rpcUrl);
            const rpcChainIdHex = await provider.getChainId();
            let balanceWei = null;
            if (input.address) {
              const checksumAddr = validateEvmAddress(input.address, 'address');
              balanceWei = (await provider.getBalance(checksumAddr)).toString();
            }
            data = { chain_id_hex: rpcChainIdHex, balance_wei: balanceWei };
          } else {
            throw new Error(`Unsupported action: ${action}`);
          }

          const pi = sanitizeUntrustedText(JSON.stringify(data ?? '')).flags || [];
          return {
            ok: true,
            action,
            data,
            ...(pi.length > 0 ? { security_warnings: pi } : {}),
          };
        } catch (err) {
          if (err instanceof SandboxError || err?.code === 'E_POLICY_DENIED' || err?.code === 'E_INVALID_ADDRESS' || err?.code === 'E_MISSING_CREDENTIAL') {
            throw err;
          }
          throw sanitizeSecretError(err, [passphrase]);
        }
      },
    },
  ];
}
