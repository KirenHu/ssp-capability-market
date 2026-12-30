import { createRequire as __sspCreateRequire } from 'node:module';
const __sspEthers = __sspCreateRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url))('ethers');
/**
 * Signing operations: EIP-1559 transactions, EIP-191 personal messages, and
 * EIP-712 typed data. Signing is deliberately split from broadcasting so the
 * policy engine (and the human approval it may request) runs on a fully
 * populated, human-readable transaction before any key is touched.
 *
 * @module ssp-evm-wallet-core/signer
 */
const { Transaction, Wallet, formatEther, getAddress, verifyMessage, verifyTypedData, } = __sspEthers;
import { selectorOfData } from './policy/evaluate.js';
const GAS_LIMIT_DEFAULT = 21000n;
const GAS_LIMIT_BUFFER = 30000n;
/** Fill in nonce, gas, and fees; throws when the chain data is unusable. */
export async function populateTransaction(request, provider) {
    const to = getAddress(request.to);
    const value = request.value === undefined ? 0n : BigInt(request.value);
    const data = request.data ?? '0x';
    if (!data.startsWith('0x'))
        throw new Error('transaction data must be 0x-prefixed hex');
    const [nonce, feeData] = await Promise.all([
        request.nonce !== undefined ? Promise.resolve(request.nonce) : provider.getNonce(request.from),
        provider.getFeeData(),
    ]);
    let gasLimit;
    let estimateError;
    if (request.gasLimit !== undefined) {
        gasLimit = request.gasLimit;
    }
    else {
        try {
            const estimated = await provider.estimateGas({ to, ...(value > 0n ? { value } : {}), ...(data !== '0x' ? { data } : {}), from: request.from });
            gasLimit = estimated + GAS_LIMIT_BUFFER;
        }
        catch (error) {
            // Estimation failure (e.g. contract revert): fall back, but report it so
            // callers do not blindly sign a transaction that burns gas and reverts.
            gasLimit = data === '0x' ? GAS_LIMIT_DEFAULT : 200000n;
            const reason = error?.shortMessage ?? error?.message;
            estimateError = reason ?? 'gas estimation failed';
        }
    }
    const eip1559 = request.type !== 0 && feeData.maxFeePerGas !== undefined;
    if (eip1559) {
        return {
            type: 2,
            chainId: request.chainId,
            from: getAddress(request.from),
            to,
            nonce,
            gasLimit,
            value,
            data,
            maxFeePerGas: request.maxFeePerGas ?? feeData.maxFeePerGas,
            maxPriorityFeePerGas: request.maxPriorityFeePerGas ?? feeData.maxPriorityFeePerGas ?? feeData.maxFeePerGas / 10n,
            ...(estimateError !== undefined ? { estimateError } : {}),
        };
    }
    const gasPrice = request.gasPrice ?? feeData.gasPrice ?? feeData.maxFeePerGas;
    if (gasPrice === undefined)
        throw new Error('chain provided neither gas price nor EIP-1559 fees');
    return {
        type: 0,
        chainId: request.chainId,
        from: getAddress(request.from),
        to,
        nonce,
        gasLimit,
        value,
        data,
        gasPrice,
        ...(estimateError !== undefined ? { estimateError } : {}),
    };
}
/** Build the human-readable view (safe for logs - contains no secrets). */
export function describeTransaction(tx) {
    return {
        type: tx.type,
        chainId: tx.chainId,
        from: tx.from,
        to: tx.to,
        nonce: tx.nonce,
        valueWei: tx.value.toString(),
        valueNative: formatEther(tx.value),
        dataLengthBytes: (tx.data.length - 2) / 2,
        ...(tx.data.length >= 10 ? { selector: selectorOfData(tx.data) } : {}),
        gasLimit: tx.gasLimit.toString(),
        ...(tx.maxFeePerGas !== undefined ? { maxFeePerGasGwei: (Number(tx.maxFeePerGas) / 1e9).toFixed(4) } : {}),
        ...(tx.gasPrice !== undefined ? { gasPriceGwei: (Number(tx.gasPrice) / 1e9).toFixed(4) } : {}),
    };
}
/** Sign a populated transaction with an unlocked wallet. */
export async function signTransaction(wallet, tx) {
    const like = {
        type: tx.type,
        chainId: tx.chainId,
        nonce: tx.nonce,
        gasLimit: tx.gasLimit,
        to: tx.to,
        value: tx.value,
        data: tx.data,
    };
    if (tx.type === 2) {
        like.maxFeePerGas = tx.maxFeePerGas;
        like.maxPriorityFeePerGas = tx.maxPriorityFeePerGas;
    }
    else if (tx.gasPrice !== undefined) {
        like.gasPrice = tx.gasPrice;
    }
    const raw = await wallet.signTransaction(like);
    const hash = Transaction.from(raw).hash ?? wallet.address; // hash is always set post-sign
    return { raw, hash: hash, transaction: describeTransaction(tx) };
}
/** Sign an EIP-191 personal message. */
export async function signMessage(wallet, message) {
    const signature = await wallet.signMessage(message);
    return { signature, address: wallet.address };
}
/** Sign EIP-712 typed data. */
export async function signTypedData(wallet, domain, types, value) {
    const signature = await wallet.signTypedData(domain, types, value);
    return { signature, address: wallet.address };
}
/** Verify an EIP-191 signature (returns the recovered address). */
export function verifyEip191(message, signature) {
    return verifyMessage(message, signature);
}
/** Verify an EIP-712 signature (returns the recovered address). */
export function verifyEip712(domain, types, value, signature) {
    return verifyTypedData(domain, types, value, signature);
}
//# sourceMappingURL=signer.js.map