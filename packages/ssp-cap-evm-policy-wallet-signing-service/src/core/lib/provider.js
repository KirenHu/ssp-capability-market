import { createRequire as __sspCreateRequire } from 'node:module';
const __sspEthers = __sspCreateRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url))('ethers');
/**
 * Chain provider abstraction: everything the wallet needs from an EVM node.
 *
 * The interface exists so the signing path can be tested (and dry-run)
 * against an in-memory mock with zero network. `JsonRpcChainProvider` is the
 * production implementation built on ethers' JsonRpcProvider.
 *
 * @module ssp-evm-wallet-core/provider
 */
const { FetchRequest, JsonRpcProvider, Network, formatEther, formatUnits, toQuantity } = __sspEthers;
import { getChain } from './chains.js';
import { SimulationUnsupportedError } from './simulate.js';
const RECEIPT_TIMEOUT_DEFAULT_MS = 120_000;
/** Probe one JSON-RPC URL with `eth_chainId` and validate the response body. */
async function probeRpc(url, timeoutMs) {
    const request = new FetchRequest(url);
    request.body = JSON.stringify({ jsonrpc: '2.0', method: 'eth_chainId', params: [], id: 1 });
    const timer = new Promise((resolve) => {
        const handle = setTimeout(() => resolve('__sspw-timeout__'), timeoutMs);
        handle.unref?.();
    });
    try {
        const response = await Promise.race([request.send(), timer]);
        if (response === '__sspw-timeout__')
            return false;
        // A 200 can still carry a JSON-RPC error (e.g. rate-limit/auth bodies),
        // so accept only a well-formed result with no error member.
        const body = response.bodyText ?? '';
        return body.includes('"result"') && !body.includes('"error"');
    }
    catch {
        return false;
    }
}
/**
 * Pick the first reachable JSON-RPC URL from a candidate list.
 *
 * Public free endpoints come and go (and some return 200 with an error body),
 * so the wallet prefers a live endpoint and falls back to the first candidate
 * when all fail — callers then surface the node error as usual.
 */
export async function pickReachableRpc(urls, timeoutMs = 2500) {
    for (const url of urls) {
        if (url === undefined || url.length === 0)
            continue;
        if (await probeRpc(url, timeoutMs))
            return url;
    }
    return urls[0] ?? '';
}
/** Production provider backed by a JSON-RPC endpoint. */
export class JsonRpcChainProvider {
    chainId;
    ethersProvider;
    constructor(chainId, rpcUrl, options = {}) {
        this.chainId = chainId;
        const fetchRequest = new FetchRequest(rpcUrl);
        for (const [key, value] of Object.entries(options.headers ?? {})) {
            fetchRequest.setHeader(key, value);
        }
        // staticNetwork avoids the provider's chainId-detection round trip.
        this.ethersProvider = new JsonRpcProvider(fetchRequest, Network.from(chainId), {
            staticNetwork: Network.from(chainId),
            batchMaxCount: 1,
        });
    }
    static fromChain(chain, rpcUrl) {
        const url = rpcUrl ?? chain.rpc[0];
        if (url === undefined)
            throw new Error(`chain ${String(chain.chainId)} has no rpc url configured`);
        return new JsonRpcChainProvider(chain.chainId, url);
    }
    /** Create a provider for a chain id, resolving custom RPC urls first. */
    static forChainId(chainId, customRpc) {
        const chain = getChain(chainId);
        if (chain === undefined && customRpc === undefined) {
            throw new Error(`unknown chain ${String(chainId)}: pass an rpc url or add it to the chain registry`);
        }
        return new JsonRpcChainProvider(chainId, customRpc ?? chain.rpc[0]);
    }
    async getChainId() {
        return await this.ethersProvider.send('eth_chainId', []);
    }
    async getBalance(address) {
        return await this.ethersProvider.getBalance(address);
    }
    async resolveName(name) {
        return await this.ethersProvider.resolveName(name);
    }
    async getNonce(address) {
        return await this.ethersProvider.getTransactionCount(address, 'pending');
    }
    async simulate(call) {
        const params = [
            {
                blockStateCalls: [
                    {
                        calls: [
                            {
                                from: call.from,
                                to: call.to,
                                value: toQuantity(call.value),
                                data: call.data,
                                ...(call.gas !== undefined ? { gas: toQuantity(call.gas) } : {}),
                            },
                        ],
                    },
                ],
                traceTransfers: true,
                validation: false,
            },
            'latest',
        ];
        let result;
        try {
            result = await this.ethersProvider.send('eth_simulateV1', params);
        }
        catch (error) {
            if (isMethodMissing(error))
                throw new SimulationUnsupportedError();
            throw error;
        }
        const block = Array.isArray(result) ? result[0] : undefined;
        const first = block?.calls?.[0];
        if (first === undefined)
            throw new Error('eth_simulateV1 returned no call result');
        return {
            status: first.status === '0x1' ? 'success' : 'reverted',
            ...(first.error?.message !== undefined ? { error: first.error.message } : {}),
            ...(typeof first.gasUsed === 'string' ? { gasUsed: BigInt(first.gasUsed) } : {}),
            logs: (first.logs ?? [])
                .filter((log) => typeof log.address === 'string' && Array.isArray(log.topics))
                .map((log) => ({ address: log.address, topics: log.topics, data: log.data ?? '0x' })),
        };
    }
    async getCode(address) {
        return await this.ethersProvider.getCode(address);
    }
    async call(transaction) {
        return await this.ethersProvider.call({
            to: transaction.to,
            data: transaction.data,
            ...(transaction.from !== undefined ? { from: transaction.from } : {}),
        });
    }
    async estimateGas(transaction) {
        return await this.ethersProvider.estimateGas({
            to: transaction.to,
            ...(transaction.data !== undefined ? { data: transaction.data } : {}),
            ...(transaction.from !== undefined ? { from: transaction.from } : {}),
            ...(transaction.value !== undefined && transaction.value > 0n ? { value: transaction.value } : {}),
        });
    }
    async getFeeData() {
        const fee = await this.ethersProvider.getFeeData();
        return {
            ...(fee.maxFeePerGas !== null && fee.maxFeePerGas !== undefined ? { maxFeePerGas: fee.maxFeePerGas } : {}),
            ...(fee.maxPriorityFeePerGas !== null && fee.maxPriorityFeePerGas !== undefined
                ? { maxPriorityFeePerGas: fee.maxPriorityFeePerGas }
                : {}),
            ...(fee.gasPrice !== null && fee.gasPrice !== undefined ? { gasPrice: fee.gasPrice } : {}),
        };
    }
    async broadcastRawTransaction(rawTransaction) {
        // send() returns the tx hash directly; broadcastTransaction would
        // resolve a full TransactionResponse we do not need here.
        return (await this.ethersProvider.send('eth_sendRawTransaction', [rawTransaction]));
    }
    async getTransactionReceipt(hash) {
        const receipt = await this.ethersProvider.getTransactionReceipt(hash);
        if (receipt === null)
            return null;
        return toReceipt(receipt);
    }
    async waitForTransaction(hash, timeoutMs = RECEIPT_TIMEOUT_DEFAULT_MS) {
        const receipt = await this.ethersProvider.waitForTransaction(hash, 1, timeoutMs);
        if (receipt === null)
            throw new Error(`transaction ${hash} not mined within ${String(timeoutMs)} ms`);
        return toReceipt(receipt);
    }
}
/** Whether an RPC error means "this endpoint does not implement the method". */
function isMethodMissing(error) {
    const inner = error?.error;
    if (inner?.code === -32601)
        return true;
    const text = `${inner?.message ?? ''} ${error instanceof Error ? error.message : String(error)}`.toLowerCase();
    return /method not found|does not exist|not supported|unsupported method|method not allowed|not available|unknown method/.test(text);
}
function toReceipt(receipt) {
    return {
        hash: receipt.hash,
        status: receipt.status === 1 ? 'success' : receipt.status === 0 ? 'reverted' : 'pending',
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
        ...(receipt.gasPrice !== undefined ? { effectiveGasPrice: receipt.gasPrice } : {}),
    };
}
/** Format wei into a human-friendly native-unit string. */
export function formatNative(wei, decimals = 18) {
    return formatEther(BigInt(wei));
}
const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function decimals() view returns (uint8)',
    'function symbol() view returns (string)',
];
/** Read one ERC-20 balance (and metadata when the spec lacks it). */
export async function tokenBalance(provider, holder, token) {
    const { Interface } = await import('ethers');
    const iface = new Interface(ERC20_ABI);
    const callData = (fn, arg) => iface.encodeFunctionData(fn, [arg]);
    const [balanceRaw, symbolRaw, decimalsRaw] = await Promise.all([
        provider.call({ to: token.address, data: callData('balanceOf', holder) }),
        token.symbol === undefined
            ? provider.call({ to: token.address, data: iface.encodeFunctionData('symbol', []) }).catch(() => undefined)
            : Promise.resolve(undefined),
        token.decimals === undefined
            ? provider.call({ to: token.address, data: iface.encodeFunctionData('decimals', []) }).catch(() => undefined)
            : Promise.resolve(undefined),
    ]);
    const balance = BigInt(balanceRaw === '0x' ? 0 : BigInt(balanceRaw));
    let symbol = token.symbol;
    if (symbol === undefined && symbolRaw !== undefined) {
        try {
            symbol = iface.decodeFunctionResult('symbol', symbolRaw)[0];
        }
        catch {
            symbol = undefined;
        }
    }
    let decimals = token.decimals;
    if (decimals === undefined && decimalsRaw !== undefined) {
        try {
            decimals = Number(iface.decodeFunctionResult('decimals', decimalsRaw)[0]);
        }
        catch {
            decimals = undefined;
        }
    }
    // formatUnits keeps full precision (Number() loses it above 2^53 atomic units).
    const formatted = decimals !== undefined && decimals <= 36 ? formatUnits(balance, decimals) : undefined;
    return { address: token.address, balance, ...(symbol !== undefined ? { symbol } : {}), ...(decimals !== undefined ? { decimals } : {}), ...(formatted !== undefined ? { formatted } : {}) };
}
/** Native + token balances for one address. */
export async function accountBalances(provider, address, tokens = []) {
    const native = await provider.getBalance(address);
    const tokenResults = await Promise.all(tokens.map(async (token) => await tokenBalance(provider, address, token).catch(() => undefined)));
    return {
        native: { balanceWei: native.toString(), formatted: formatEther(native) },
        tokens: tokenResults.filter((entry) => entry !== undefined),
    };
}
//# sourceMappingURL=provider.js.map