import { createRequire as __sspCreateRequire } from 'node:module';
const __sspEthers = __sspCreateRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url))('ethers');
/**
 * BIP-39 mnemonic handling and account derivation, on top of ethers v6.
 *
 * All derivation follows the well-known EVM path m/44'/60'/0'/0/i.
 *
 * @module ssp-evm-wallet-core/account
 */
import { randomUUID } from 'node:crypto';
const { HDNodeWallet, Mnemonic, Wallet, getAddress, hexlify, randomBytes, toUtf8Bytes, } = __sspEthers;
/** The standard EVM BIP-44 derivation path prefix. */
export const DEFAULT_DERIVATION_PREFIX = "m/44'/60'/0'/0";
/** Bytes of entropy for each mnemonic word count. */
const ENTROPY_BYTES = {
    12: 16,
    15: 20,
    18: 24,
    21: 28,
    24: 32,
};
/** Derive a full path for an HD account index. */
export function derivationPathFor(index) {
    return `${DEFAULT_DERIVATION_PREFIX}/${String(index)}`;
}
/** Whether the phrase is a valid BIP-39 mnemonic (checksum included). */
export function isValidMnemonic(phrase) {
    try {
        Mnemonic.fromPhrase(phrase.trim().replace(/\s+/g, ' '));
        return true;
    }
    catch {
        return false;
    }
}
/** Normalize whitespace in a mnemonic phrase. */
export function normalizeMnemonic(phrase) {
    return phrase.trim().replace(/\s+/g, ' ');
}
/** Generate a fresh BIP-39 mnemonic with OS randomness. */
export function generateMnemonic(words = 12) {
    const entropy = randomBytes(ENTROPY_BYTES[words]);
    return Mnemonic.fromEntropy(entropy).phrase;
}
/** Derive account `index` from a mnemonic at the standard EVM path. */
export function deriveFromMnemonic(phrase, index = 0, pathPrefix = DEFAULT_DERIVATION_PREFIX) {
    const normalized = normalizeMnemonic(phrase);
    const mnemonic = Mnemonic.fromPhrase(normalized); // throws when invalid
    const wallet = HDNodeWallet.fromMnemonic(mnemonic, `${pathPrefix}/${String(index)}`);
    return {
        address: wallet.address,
        privateKey: wallet.privateKey,
        path: `${pathPrefix}/${String(index)}`,
        index,
    };
}
/** Wrap a raw private key (hex) into account material; validates the key. */
export function accountFromPrivateKey(privateKey) {
    const trimmed = privateKey.trim();
    const normalized = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
    const wallet = new Wallet(normalized); // throws when invalid
    return { address: wallet.address, privateKey: wallet.privateKey };
}
/** Derive the address that a private key controls, without keeping the key. */
export function addressOfPrivateKey(privateKey) {
    return accountFromPrivateKey(privateKey).address;
}
/** Deterministic mnemonic group id: same phrase -> same id (SHA-256, first 16 hex). */
export async function mnemonicId(phrase) {
    const bytes = toUtf8Bytes(normalizeMnemonic(phrase).toLowerCase());
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Buffer.from(digest).toString('hex').slice(0, 16);
}
/** Generate a random account id (uuid v4). */
export function newAccountId() {
    return randomUUID();
}
/** Checksum an address; throws on invalid input. */
export function toChecksumAddress(address) {
    return getAddress(address.trim());
}
/** Validate and normalize a hex blob (`0x`-prefixed). */
export function normalizeHexData(data) {
    if (data === undefined || data === '')
        return undefined;
    const trimmed = data.trim();
    const normalized = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
    if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(normalized))
        throw new Error(`invalid hex data: ${maskHexForError(normalized)}`);
    return normalized === '0x' ? '0x' : normalized.toLowerCase();
}
function maskHexForError(value) {
    return `${value.slice(0, 12)}…(len ${String(value.length)})`;
}
/** Hexlify arbitrary bytes for consistent 0x formatting. */
export function hexlifyBytes(bytes) {
    return hexlify(bytes);
}
//# sourceMappingURL=account.js.map