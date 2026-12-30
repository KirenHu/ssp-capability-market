import { createRequire as __sspCreateRequire } from 'node:module';
const __sspEthers = __sspCreateRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url))('ethers');
/**
 * Intent classification: what a transaction or typed-data signature actually
 * does to the signer's assets.
 *
 * A native `value` check alone cannot tell a harmless contract call from
 * `transfer(attacker, balance)` or an unlimited `approve` — both carry
 * `value: 0`. The classifier decodes the well-known asset-moving and
 * permission-granting shapes (ERC-20/721/1155, Permit2, EIP-2612,
 * EIP-3009, marketplace orders) so the policy engine can gate them and
 * approval prompts can show real amounts instead of raw calldata.
 *
 * Classification is pure and offline (no RPC); token metadata (symbol,
 * decimals) is attached by callers that have a provider.
 *
 * @module ssp-evm-wallet-core/intent
 */
const { Interface, TypedDataEncoder, getAddress } = __sspEthers;
/** Intents that move assets or grant permissions over them. */
export const SENSITIVE_INTENTS = [
    'token-transfer',
    'token-approve',
    'nft-transfer',
    'nft-approval',
    'permit',
    'permit-transfer',
    'transfer-authorization',
    'order',
];
/** Intents carrying a fungible token amount that `tokenLimits` can cap. */
export const AMOUNT_INTENTS = [
    'token-transfer',
    'token-approve',
    'permit',
    'permit-transfer',
    'transfer-authorization',
];
const ERC_ABI = new Interface([
    'function transfer(address to, uint256 amount)',
    'function transferFrom(address from, address to, uint256 amount)',
    'function approve(address spender, uint256 amount)',
    'function increaseAllowance(address spender, uint256 addedValue)',
    'function setApprovalForAll(address operator, bool approved)',
    'function safeTransferFrom(address from, address to, uint256 tokenId)',
    'function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)',
    'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
    'function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)',
]);
const PERMIT2_ABI = new Interface([
    'function approve(address token, address spender, uint160 amount, uint48 expiration)',
]);
/** Canonical Permit2 deployment (same address on every chain). */
export const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
/** Amounts at or above this are treated as "unlimited" (MaxUint256, MaxUint160 …). */
const UNLIMITED_THRESHOLD = 2n ** 128n;
function isUnlimited(amount) {
    return amount >= UNLIMITED_THRESHOLD;
}
function checksum(value) {
    if (typeof value !== 'string')
        return undefined;
    try {
        return getAddress(value);
    }
    catch {
        return undefined;
    }
}
function bigintOf(value) {
    try {
        if (typeof value === 'bigint')
            return value;
        if (typeof value === 'number' && Number.isInteger(value))
            return BigInt(value);
        if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(value.trim()))
            return BigInt(value.trim());
    }
    catch {
        return undefined;
    }
    return undefined;
}
function tryDecode(iface, data) {
    try {
        return iface.parseTransaction({ data });
    }
    catch {
        return null;
    }
}
/**
 * Classify a transaction by its calldata.
 *
 * @param tx - `to` (contract or recipient), `value` in wei, `data` calldata.
 * @returns the decoded intent; unknown calldata is `contract-call`.
 */
export function classifyTransaction(tx) {
    const data = (tx.data ?? '0x').trim();
    const to = checksum(tx.to);
    if (data === '0x' || data === '') {
        return { kind: 'native-transfer', ...(to !== undefined ? { recipient: to } : {}), amount: BigInt(tx.value ?? 0).toString() };
    }
    if (to !== undefined && to === PERMIT2_ADDRESS) {
        const parsed = tryDecode(PERMIT2_ABI, data);
        if (parsed !== null && parsed.name === 'approve') {
            const amount = BigInt(parsed.args[2]);
            const token = checksum(parsed.args[0]);
            const spender = checksum(parsed.args[1]);
            if (amount === 0n)
                return { kind: 'token-revoke', method: 'Permit2.approve', token, spender, amount: '0' };
            return {
                kind: 'token-approve',
                method: 'Permit2.approve',
                token,
                spender,
                amount: amount.toString(),
                ...(amount >= 2n ** 159n ? { unlimited: true } : {}),
                deadline: Number(parsed.args[3]),
            };
        }
    }
    const parsed = tryDecode(ERC_ABI, data);
    if (parsed === null)
        return { kind: 'contract-call' };
    const args = parsed.args;
    switch (parsed.name) {
        case 'transfer':
            return { kind: 'token-transfer', method: 'transfer', token: to, recipient: checksum(args[0]), amount: args[1].toString() };
        case 'transferFrom':
            return { kind: 'token-transfer', method: 'transferFrom', token: to, recipient: checksum(args[1]), amount: args[2].toString() };
        case 'approve':
        case 'increaseAllowance': {
            const amount = args[1];
            if (parsed.name === 'approve' && amount === 0n) {
                return { kind: 'token-revoke', method: 'approve', token: to, spender: checksum(args[0]), amount: '0' };
            }
            return {
                kind: 'token-approve',
                method: parsed.name,
                token: to,
                spender: checksum(args[0]),
                amount: amount.toString(),
                ...(isUnlimited(amount) ? { unlimited: true } : {}),
            };
        }
        case 'setApprovalForAll':
            return args[1] === true
                ? { kind: 'nft-approval', method: 'setApprovalForAll', token: to, spender: checksum(args[0]), unlimited: true }
                : { kind: 'token-revoke', method: 'setApprovalForAll', token: to, spender: checksum(args[0]) };
        case 'safeTransferFrom':
        case 'safeBatchTransferFrom':
            return { kind: 'nft-transfer', method: parsed.name, token: to, recipient: checksum(args[1]) };
        default:
            return { kind: 'contract-call' };
    }
}
function primaryTypeOf(types) {
    const withoutDomain = Object.fromEntries(Object.entries(types).filter(([name]) => name !== 'EIP712Domain'));
    try {
        return TypedDataEncoder.getPrimaryType(withoutDomain);
    }
    catch {
        return undefined;
    }
}
function recordOf(value) {
    return value !== null && typeof value === 'object' ? value : {};
}
/**
 * Classify an EIP-712 payload by its primary type.
 *
 * @returns the decoded intent; unknown shapes are `typed-data`.
 */
export function classifyTypedData(input) {
    const primary = primaryTypeOf(input.types);
    const verifying = checksum(input.domain.verifyingContract);
    const message = input.value ?? {};
    const deadlineOf = (raw) => {
        const n = bigintOf(raw);
        return n === undefined ? undefined : Number(n);
    };
    switch (primary) {
        case 'Permit': {
            // EIP-2612: owner, spender, value, nonce, deadline. DAI: holder, spender, nonce, expiry, allowed.
            if ('allowed' in message) {
                const allowed = message.allowed === true || message.allowed === 'true';
                return allowed
                    ? { kind: 'permit', method: 'Permit(DAI)', token: verifying, spender: checksum(message.spender), unlimited: true, deadline: deadlineOf(message.expiry) }
                    : { kind: 'token-revoke', method: 'Permit(DAI)', token: verifying, spender: checksum(message.spender) };
            }
            const amount = bigintOf(message.value);
            return {
                kind: 'permit',
                method: 'Permit',
                token: verifying,
                spender: checksum(message.spender),
                ...(amount !== undefined ? { amount: amount.toString(), ...(isUnlimited(amount) ? { unlimited: true } : {}) } : { unlimited: true }),
                deadline: deadlineOf(message.deadline),
            };
        }
        case 'PermitSingle': {
            const details = recordOf(message.details);
            const amount = bigintOf(details.amount);
            return {
                kind: 'permit',
                method: 'Permit2.PermitSingle',
                token: checksum(details.token),
                spender: checksum(message.spender),
                ...(amount !== undefined ? { amount: amount.toString(), ...(amount >= 2n ** 159n ? { unlimited: true } : {}) } : { unlimited: true }),
                deadline: deadlineOf(message.sigDeadline),
            };
        }
        case 'PermitBatch':
            // Several tokens at once: never summarize to a single amount.
            return { kind: 'permit', method: 'Permit2.PermitBatch', spender: checksum(message.spender), unlimited: true, deadline: deadlineOf(message.sigDeadline) };
        case 'PermitTransferFrom':
        case 'PermitWitnessTransferFrom': {
            const permitted = recordOf(message.permitted);
            const amount = bigintOf(permitted.amount);
            return {
                kind: 'permit-transfer',
                method: `Permit2.${primary}`,
                token: checksum(permitted.token),
                spender: checksum(message.spender),
                ...(amount !== undefined ? { amount: amount.toString() } : { unlimited: true }),
                deadline: deadlineOf(message.deadline),
            };
        }
        case 'PermitBatchTransferFrom':
        case 'PermitBatchWitnessTransferFrom':
            return { kind: 'permit-transfer', method: `Permit2.${primary}`, spender: checksum(message.spender), unlimited: true, deadline: deadlineOf(message.deadline) };
        case 'TransferWithAuthorization':
        case 'ReceiveWithAuthorization': {
            const amount = bigintOf(message.value);
            return {
                kind: 'transfer-authorization',
                method: primary,
                token: verifying,
                recipient: checksum(message.to),
                ...(amount !== undefined ? { amount: amount.toString() } : { unlimited: true }),
                deadline: deadlineOf(message.validBefore),
            };
        }
        case 'OrderComponents':
        case 'Order':
        case 'BulkOrder':
            return { kind: 'order', method: primary, ...(verifying !== undefined ? { spender: verifying } : {}) };
        default:
            return { kind: 'typed-data', ...(primary !== undefined ? { method: primary } : {}) };
    }
}
/** Parse the serialized typed data carried by a policy request, when possible. */
export function classifySerializedTypedData(serialized) {
    if (serialized === undefined)
        return undefined;
    try {
        const parsed = JSON.parse(serialized);
        if (parsed.types === undefined || parsed.value === undefined)
            return undefined;
        return classifyTypedData({ domain: parsed.domain ?? {}, types: parsed.types, value: parsed.value });
    }
    catch {
        return undefined;
    }
}
/** Encode `transfer(to, amount)` calldata for an ERC-20 token. */
export function encodeErc20Transfer(to, amount) {
    return ERC_ABI.encodeFunctionData('transfer', [getAddress(to), amount]);
}
/** Encode `approve(spender, amount)` calldata for an ERC-20 token. */
export function encodeErc20Approve(spender, amount) {
    return ERC_ABI.encodeFunctionData('approve', [getAddress(spender), amount]);
}
const ERC20_READ = new Interface([
    'function allowance(address owner, address spender) view returns (uint256)',
    'function balanceOf(address owner) view returns (uint256)',
    'function decimals() view returns (uint8)',
    'function symbol() view returns (string)',
    'function name() view returns (string)',
    'function version() view returns (string)',
]);
/** Encode an ERC-20 read call (`allowance`, `balanceOf`, `decimals`, `symbol`, `name`, `version`). */
export function encodeErc20Read(fn, args = []) {
    return ERC20_READ.encodeFunctionData(fn, args);
}
/** Decode an ERC-20 read result; undefined when the node returned nothing usable. */
export function decodeErc20Read(fn, raw) {
    if (raw === '0x' || raw === '')
        return undefined;
    try {
        return ERC20_READ.decodeFunctionResult(fn, raw)[0];
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=intent.js.map