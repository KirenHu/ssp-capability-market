import { createRequire as __sspCreateRequire } from 'node:module';
const __sspEthers = __sspCreateRequire(new URL('../../../vendor/_anchor.cjs', import.meta.url))('ethers');
/**
 * The wallet vault: on-disk account index plus per-account encrypted key
 * files, with an in-memory unlocked state and auto-lock.
 *
 * On-disk layout inside the vault directory:
 *
 * ```text
 * vault.json           account metadata (no secrets)
 * policy.json          signing policy (no secrets)
 * limits.json          hard limits + whitelist switch (no secrets)
 * security.json        pre-signing security check settings (no secrets)
 * denylist.json        user denylist; denylist-feeds.json caches public feeds
 * spend-state.json     rolling-24h spend tracking (no secrets)
 * keys/<accountId>.json  AES-256-GCM encrypted key material (0600)
 * audit/audit-<date>.jsonl  append-only audit trail (no secrets)
 * ```
 *
 * Key files bind the account id into the GCM AAD, so a file renamed over
 * another account fails decryption instead of yielding the wrong key.
 *
 * @module ssp-evm-wallet-core/vault
 */
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
const { Wallet } = __sspEthers;
import { DEFAULT_KDF_PARAMS, DecryptError, decryptSecret, encryptSecret, } from './crypto.js';
import { accountFromPrivateKey, derivationPathFor, deriveFromMnemonic, generateMnemonic, isValidMnemonic, mnemonicId, newAccountId, normalizeMnemonic, toChecksumAddress, } from './account.js';
import { assertNoSecrets } from './redact.js';
import { AuditLog } from './audit.js';
import { SpendTracker } from './policy/spend.js';
import { evaluatePolicy, intentOf, validatePolicy } from './policy/evaluate.js';
import { TxJournal } from './journal.js';
import { AddressBook } from './addressbook.js';
import { policyPreset } from './policy/presets.js';
import { defaultLimits, normalizeLimits, validateLimits } from './limits.js';
import { Denylist } from './denylist.js';
import { loadSecuritySettings, normalizeSecuritySettings, validateSecuritySettings } from './security.js';
import { ReloadingState } from './reloading.js';
const DEFAULT_AUTO_LOCK_MS = 15 * 60_000;
/** Vault is locked (or auto-locked); unlock before signing operations. */
export class VaultLockedError extends Error {
    constructor(message = 'wallet vault is locked') {
        super(message);
        this.name = 'VaultLockedError';
    }
}
/** Account not found by id or address. */
export class AccountNotFoundError extends Error {
    accountId;
    constructor(selector) {
        super(`no account matching "${selector}"`);
        this.name = 'AccountNotFoundError';
    }
}
/** An account whose key material is decrypted in memory. */
export class UnlockedAccount {
    meta;
    wallet;
    secret;
    zeroized = false;
    constructor(meta, secret) {
        this.meta = meta;
        this.secret = secret;
        this.wallet = new Wallet(secret.privateKey);
        if (this.wallet.address.toLowerCase() !== meta.address.toLowerCase()) {
            throw new Error(`key file for account ${meta.label} does not control ${meta.address}`);
        }
    }
    /** Best-effort scrub of in-memory key material. JS strings are immutable -
     * this removes references so the GC can reclaim them - true zeroization is
     * impossible for strings, which is why we also keep the material scoped. */
    zeroize() {
        if (this.zeroized)
            return;
        this.zeroized = true;
        overwriteString(this.secret.privateKey);
        if (this.secret.mnemonic !== undefined)
            overwriteString(this.secret.mnemonic);
        if (this.secret.derivationPath !== undefined)
            overwriteString(this.secret.derivationPath);
    }
    /** Reveal key material (call sites must gate on policy + approval). */
    reveal() {
        if (this.zeroized)
            throw new VaultLockedError('account was zeroized');
        return { ...this.secret };
    }
}
function overwriteString(value) {
    // Strings are immutable in JS; this is best-effort. See class docs.
    try {
        value.replace(/./g, '\0');
    }
    catch {
        // Ignore.
    }
}
/** The vault manager. */
export class WalletVault {
    /** Account index, policy, limits and security settings follow their files (see ReloadingState). */
    indexFile;
    policyFile;
    limitsFile;
    securityFile;
    get index() {
        return this.indexFile.get();
    }
    set index(next) {
        this.indexFile.set(next);
    }
    get policy() {
        return this.policyFile.get();
    }
    set policy(next) {
        this.policyFile.set(next);
    }
    get limits() {
        return this.limitsFile.get();
    }
    set limits(next) {
        this.limitsFile.set(next);
    }
    get security() {
        return this.securityFile.get();
    }
    set security(next) {
        this.securityFile.set(next);
    }
    config;
    unlockedAccounts = new Map();
    passphrase;
    lastActivity = 0;
    audit;
    spend;
    /** Signed-transaction journal (status, history, speed-up, idempotency). */
    journal;
    /** Counterparty labels. */
    addressBook;
    /** Addresses the wallet refuses to pay or grant permissions to. */
    denylist;
    constructor(config, index, policy, limits, security) {
        this.config = { autoLockMs: DEFAULT_AUTO_LOCK_MS, ...config };
        const dir = config.directory;
        this.indexFile = new ReloadingState(join(dir, 'vault.json'), index, parseVaultIndex);
        this.policyFile = new ReloadingState(join(dir, 'policy.json'), policy, (raw) => {
            const errors = validatePolicy(raw);
            if (errors.length > 0)
                throw new Error(`invalid policy: ${errors.join('; ')}`);
            return raw;
        });
        this.limitsFile = new ReloadingState(join(dir, 'limits.json'), limits, (raw) => {
            const errors = validateLimits(raw);
            if (errors.length > 0)
                throw new Error(`invalid limits: ${errors.join('; ')}`);
            return normalizeLimits(raw);
        });
        this.securityFile = new ReloadingState(join(dir, 'security.json'), security, (raw) => {
            const errors = validateSecuritySettings(raw);
            if (errors.length > 0)
                throw new Error(`invalid security settings: ${errors.join('; ')}`);
            return normalizeSecuritySettings(raw);
        });
        this.audit = new AuditLog(config.directory);
        this.spend = new SpendTracker(config.directory);
        this.journal = new TxJournal(config.directory);
        this.addressBook = new AddressBook(config.directory);
        this.denylist = new Denylist(config.directory);
    }
    /** Open (or initialize) a vault directory. */
    static async open(config) {
        await mkdir(join(config.directory, 'keys'), { recursive: true });
        const indexPath = join(config.directory, 'vault.json');
        let index;
        try {
            index = JSON.parse(await readFile(indexPath, 'utf8'));
            if (index.version !== 1)
                throw new Error(`unsupported vault version ${String(index.version)}`);
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                index = {
                    version: 1,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    accounts: [],
                };
                await writeJsonPrivate(indexPath, index);
            }
            else {
                throw error;
            }
        }
        const policyPath = join(config.directory, 'policy.json');
        let policy;
        try {
            policy = JSON.parse(await readFile(policyPath, 'utf8'));
            const errors = validatePolicy(policy);
            if (errors.length > 0)
                throw new Error(`invalid policy: ${errors.join('; ')}`);
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                // Fresh vaults start in agent autonomy (within the hard limits); an
                // existing policy.json is never changed by an upgrade.
                policy = policyPreset('agent-semi');
                await writeJsonPrivate(policyPath, policy);
            }
            else {
                throw error;
            }
        }
        // Limits fail closed like the policy: a corrupt file stops the vault from
        // opening instead of silently dropping the user's caps.
        const limitsPath = join(config.directory, 'limits.json');
        let limits;
        try {
            const raw = JSON.parse(await readFile(limitsPath, 'utf8'));
            const errors = validateLimits(raw);
            if (errors.length > 0)
                throw new Error(`invalid limits: ${errors.join('; ')}`);
            limits = normalizeLimits(raw);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                limits = defaultLimits();
            else
                throw error;
        }
        // Security settings and the user denylist fail closed too: losing either
        // silently would switch protections off.
        const security = await loadSecuritySettings(join(config.directory, 'security.json'));
        const vault = new WalletVault(config, index, policy, limits, security);
        await vault.spend.load().catch(() => undefined);
        await vault.journal.load().catch(() => undefined);
        await vault.addressBook.load().catch(() => undefined);
        await vault.denylist.load();
        return vault;
    }
    // ── status & locking ────────────────────────────────────────────────────
    /** Vault directory path. */
    get directory() {
        return this.config.directory;
    }
    /** Whether key material is currently decrypted in memory. */
    get unlocked() {
        return this.unlockedAccounts.size > 0 && this.passphrase !== undefined;
    }
    /** Auto-lock interval in ms. */
    get autoLockMs() {
        return this.config.autoLockMs ?? DEFAULT_AUTO_LOCK_MS;
    }
    /** Current signing policy (no secrets). */
    getPolicy() {
        return structuredPolicyClone(this.policy);
    }
    /** Replace the signing policy after validation. */
    async setPolicy(next) {
        const errors = validatePolicy(next);
        if (errors.length > 0)
            throw new Error(`invalid policy: ${errors.join('; ')}`);
        this.policy = next;
        await writeJsonPrivate(join(this.config.directory, 'policy.json'), next);
    }
    /** Current hard limits (no secrets). */
    getLimits() {
        return JSON.parse(JSON.stringify(this.limits));
    }
    /** Replace the hard limits after validation. Callers decide who may loosen them. */
    async setLimits(next) {
        const limits = normalizeLimits({ ...next, updatedAt: new Date().toISOString() });
        this.limits = limits;
        await writeJsonPrivate(join(this.config.directory, 'limits.json'), limits);
        return this.getLimits();
    }
    /** Current security check settings. */
    getSecuritySettings() {
        return JSON.parse(JSON.stringify(this.security));
    }
    /** Replace the security settings after validation. Callers decide who may loosen them. */
    async setSecuritySettings(next) {
        const errors = validateSecuritySettings(next);
        if (errors.length > 0)
            throw new Error(`invalid security settings: ${errors.join('; ')}`);
        this.security = normalizeSecuritySettings({ ...next, updatedAt: new Date().toISOString() });
        await writeJsonPrivate(join(this.config.directory, 'security.json'), this.security);
        return this.getSecuritySettings();
    }
    /** Overall vault status (no secrets). */
    status() {
        return {
            directory: this.config.directory,
            unlocked: this.unlocked,
            ...(this.unlocked ? { idleMs: Date.now() - this.lastActivity } : {}),
            autoLockMs: this.autoLockMs,
            accountCount: this.index.accounts.length,
            policySummary: {
                defaultEffect: this.policy.defaultEffect,
                ruleCount: this.policy.rules.length,
                updatedAt: this.policy.updatedAt,
            },
            vaultCreatedAt: this.index.createdAt,
        };
    }
    /** Throw VaultLockedError when not unlocked, refreshing activity time. */
    ensureUnlocked() {
        if (!this.unlocked)
            throw new VaultLockedError();
        this.lastActivity = Date.now();
    }
    /** Auto-lock when idle beyond the configured interval. */
    maybeAutoLock() {
        if (!this.unlocked)
            return false;
        if (Date.now() - this.lastActivity >= this.autoLockMs) {
            this.lock();
            return true;
        }
        return false;
    }
    /** Decrypt all account keys and keep them in memory until lock(). */
    async unlock(passphrase) {
        const accounts = [];
        for (const meta of this.index.accounts) {
            const secret = await this.readAccountSecret(meta.id, passphrase);
            accounts.push(new UnlockedAccount(meta, secret));
        }
        this.unlockedAccounts = new Map(accounts.map((account) => [account.meta.id, account]));
        this.passphrase = passphrase;
        this.lastActivity = Date.now();
    }
    /** Drop and best-effort-scrub all decrypted key material. */
    lock() {
        for (const account of this.unlockedAccounts.values())
            account.zeroize();
        this.unlockedAccounts = new Map();
        if (this.passphrase !== undefined)
            overwriteString(this.passphrase);
        this.passphrase = undefined;
        this.lastActivity = 0;
    }
    // ── accounts ─────────────────────────────────────────────────────────────
    /** List account metadata (no secrets). */
    listAccounts() {
        return this.index.accounts.map((meta) => ({ ...meta }));
    }
    /** Find an account by id, address (case-insensitive), or label. */
    findAccount(selector) {
        const normalized = selector.trim();
        const lower = normalized.toLowerCase();
        return (this.index.accounts.find((meta) => meta.id === normalized) ??
            this.index.accounts.find((meta) => meta.address.toLowerCase() === lower) ??
            this.index.accounts.find((meta) => meta.label.toLowerCase() === lower));
    }
    /** Require an account to exist. */
    requireAccount(selector) {
        const meta = this.findAccount(selector);
        if (meta === undefined)
            throw new AccountNotFoundError(selector);
        return meta;
    }
    /** The unlocked account for a selector (throws when locked/missing). */
    getUnlockedAccount(selector) {
        this.ensureUnlocked();
        const meta = this.requireAccount(selector);
        const account = this.unlockedAccounts.get(meta.id);
        if (account === undefined)
            throw new VaultLockedError(`account ${meta.label} is not unlocked`);
        this.lastActivity = Date.now();
        return account;
    }
    /**
     * The unlocked account for signing. An account added after this process
     * unlocked the vault (another process, or the CLI) is decrypted here with the
     * session passphrase, so it signs without a restart.
     */
    async unlockedAccount(selector) {
        this.ensureUnlocked();
        const meta = this.requireAccount(selector);
        const known = this.unlockedAccounts.get(meta.id);
        if (known !== undefined) {
            this.lastActivity = Date.now();
            return known;
        }
        if (this.passphrase === undefined)
            throw new VaultLockedError(`account ${meta.label} is not unlocked`);
        const secret = await this.readAccountSecret(meta.id, this.passphrase);
        const account = new UnlockedAccount(meta, secret);
        this.unlockedAccounts.set(meta.id, account);
        this.lastActivity = Date.now();
        return account;
    }
    /** The stored passphrase (for re-encrypting on new accounts); internal. */
    currentPassphrase() {
        return this.passphrase;
    }
    /** Generate a fresh HD account (new random mnemonic). */
    async createAccount(options = {}, passphrase) {
        const effectivePassphrase = passphrase ?? this.passphrase;
        if (effectivePassphrase === undefined) {
            throw new VaultLockedError('vault must be unlocked (or a passphrase supplied) to create accounts');
        }
        const phrase = generateMnemonic(options.words ?? 12);
        const derived = deriveFromMnemonic(phrase, 0);
        const meta = {
            id: newAccountId(),
            label: options.label ?? `Account ${String(this.index.accounts.length + 1)}`,
            address: derived.address,
            source: 'generated',
            derivationPath: derived.path,
            index: 0,
            mnemonicId: await mnemonicId(phrase),
            createdAt: new Date().toISOString(),
        };
        await this.persistAccount(meta, { privateKey: derived.privateKey, mnemonic: phrase, derivationPath: derived.path }, effectivePassphrase);
        await this.auditAppend('account.created', { accountId: meta.id, address: meta.address, source: 'generated' }, [
            derived.privateKey,
            phrase,
        ]);
        return { meta, mnemonic: phrase };
    }
    /**
     * Derive the next HD account from an existing account's mnemonic
     * (MetaMask "Add account"): same seed, next unused index. Requires the
     * vault to be unlocked so the source mnemonic can be read in memory.
     */
    async deriveAccount(input) {
        const source = await this.unlockedAccount(input.fromAccountId);
        const secret = source.reveal();
        if (secret.mnemonic === undefined || source.meta.mnemonicId === undefined) {
            throw new Error(`account ${source.meta.label} was not derived from a mnemonic; cannot derive siblings`);
        }
        const siblings = this.index.accounts.filter((meta) => meta.mnemonicId === source.meta.mnemonicId);
        const index = input.index ?? Math.max(...siblings.map((meta) => meta.index ?? 0)) + 1;
        if (!Number.isInteger(index) || index < 0)
            throw new Error('index must be a non-negative integer');
        if (siblings.some((meta) => meta.index === index))
            throw new Error(`index ${String(index)} already exists for this mnemonic`);
        const derived = deriveFromMnemonic(secret.mnemonic, index);
        const meta = {
            id: newAccountId(),
            label: input.label ?? `${source.meta.label} #${String(index + 1)}`,
            address: derived.address,
            source: source.meta.source,
            derivationPath: derived.path,
            index,
            mnemonicId: source.meta.mnemonicId,
            createdAt: new Date().toISOString(),
            ...(source.meta.backedUp === true ? { backedUp: true } : {}),
        };
        const passphrase = this.passphrase;
        if (passphrase === undefined)
            throw new VaultLockedError();
        await this.persistAccount(meta, { privateKey: derived.privateKey, mnemonic: secret.mnemonic, derivationPath: derived.path }, passphrase);
        await this.auditAppend('account.derived', { accountId: meta.id, address: meta.address, index, from: source.meta.id }, [
            derived.privateKey,
            secret.mnemonic,
        ]);
        return { meta };
    }
    /** Import an account from a BIP-39 mnemonic. */
    async importMnemonic(input, passphrase) {
        const effectivePassphrase = passphrase ?? this.passphrase;
        if (effectivePassphrase === undefined)
            throw new VaultLockedError('vault must be unlocked to import accounts');
        const phrase = normalizeMnemonic(input.mnemonic);
        if (!isValidMnemonic(phrase))
            throw new Error('invalid BIP-39 mnemonic (checksum failed)');
        const derived = deriveFromMnemonic(phrase, input.index ?? 0);
        const id = await mnemonicId(phrase);
        const meta = {
            id: newAccountId(),
            label: input.label ?? `Imported ${derived.address.slice(0, 8)}`,
            address: derived.address,
            source: 'imported-mnemonic',
            derivationPath: derived.path,
            index: input.index ?? 0,
            mnemonicId: id,
            createdAt: new Date().toISOString(),
        };
        await this.persistAccount(meta, { privateKey: derived.privateKey, mnemonic: phrase, derivationPath: derived.path }, effectivePassphrase);
        await this.auditAppend('account.imported', { accountId: meta.id, address: meta.address, source: 'imported-mnemonic' }, [
            derived.privateKey,
            phrase,
        ]);
        return { meta, mnemonicId: id };
    }
    /** Import an account from a raw private key. */
    async importPrivateKey(input, passphrase) {
        const effectivePassphrase = passphrase ?? this.passphrase;
        if (effectivePassphrase === undefined)
            throw new VaultLockedError('vault must be unlocked to import accounts');
        const material = accountFromPrivateKey(input.privateKey);
        const meta = {
            id: newAccountId(),
            label: input.label ?? `Imported ${material.address.slice(0, 8)}`,
            address: material.address,
            source: 'imported-private-key',
            createdAt: new Date().toISOString(),
        };
        await this.persistAccount(meta, { privateKey: material.privateKey }, effectivePassphrase);
        await this.auditAppend('account.imported', { accountId: meta.id, address: meta.address, source: 'imported-private-key' }, [
            material.privateKey,
        ]);
        return { meta };
    }
    /** Import an account from a Web3 Secret Storage keystore JSON. */
    async importKeystore(input, passphrase) {
        const effectivePassphrase = passphrase ?? this.passphrase;
        if (effectivePassphrase === undefined)
            throw new VaultLockedError('vault must be unlocked to import accounts');
        const wallet = await Wallet.fromEncryptedJson(input.keystoreJson, input.keystorePassphrase);
        const meta = {
            id: newAccountId(),
            label: input.label ?? `Imported ${wallet.address.slice(0, 8)}`,
            address: wallet.address,
            source: 'imported-keystore',
            createdAt: new Date().toISOString(),
        };
        await this.persistAccount(meta, { privateKey: wallet.privateKey }, effectivePassphrase);
        await this.auditAppend('account.imported', { accountId: meta.id, address: wallet.address, source: 'imported-keystore' }, [
            wallet.privateKey,
        ]);
        return { meta };
    }
    /** Remove an account (encrypted key file + index entry). */
    async removeAccount(accountId) {
        const meta = this.requireAccount(accountId);
        const keyPath = this.keyPath(meta.id);
        await rm(keyPath, { force: true });
        this.index = {
            ...this.index,
            accounts: this.index.accounts.filter((account) => account.id !== meta.id),
            updatedAt: new Date().toISOString(),
        };
        if (this.index.activeAccountId === meta.id) {
            const { activeAccountId: _drop, ...rest } = this.index;
            this.index = rest;
        }
        await writeJsonPrivate(join(this.config.directory, 'vault.json'), this.index);
        this.unlockedAccounts.delete(meta.id);
        await this.auditAppend('account.removed', { accountId: meta.id, address: meta.address });
        return meta;
    }
    /** Rename an account (labels are display-only; addresses never change). */
    async renameAccount(accountId, label) {
        const trimmed = label.trim();
        if (trimmed.length === 0 || trimmed.length > 64)
            throw new Error('label must be 1-64 characters');
        const meta = this.requireAccount(accountId);
        const previous = meta.label;
        meta.label = trimmed;
        const unlocked = this.unlockedAccounts.get(meta.id);
        if (unlocked !== undefined)
            unlocked.meta.label = trimmed;
        this.index.updatedAt = new Date().toISOString();
        await writeJsonPrivate(join(this.config.directory, 'vault.json'), this.index);
        await this.auditAppend('account.renamed', { accountId: meta.id, address: meta.address, from: previous, to: trimmed });
        return { ...meta };
    }
    /** Mark an HD account's mnemonic as backed up. */
    async markBackedUp(accountId) {
        const meta = this.requireAccount(accountId);
        meta.backedUp = true;
        await writeJsonPrivate(join(this.config.directory, 'vault.json'), this.index);
    }
    /** Export an account as a Web3 Secret Storage keystore JSON. */
    async exportKeystore(accountId, keystorePassphrase) {
        const account = await this.unlockedAccount(accountId);
        const secret = account.reveal();
        const wallet = new Wallet(secret.privateKey);
        const json = await wallet.encrypt(keystorePassphrase);
        return { json, address: wallet.address };
    }
    // ── policy integration ──────────────────────────────────────────────────
    /**
     * Evaluate the signing policy for a request against the current spend
     * window. Pure: performs no signing and asks no questions.
     */
    evaluateSignPolicy(request) {
        const spent = request.type === 'signTransaction' ? this.spend.spentLast24hWei(request.account.address) : 0n;
        const intent = intentOf(request);
        const tokenSpent = intent?.token !== undefined ? this.spend.tokenSpentLast24h(request.account.address, intent.token) : 0n;
        return evaluatePolicy(this.policy, request, spent, {
            events: this.spend.events(),
            now: Date.now(),
            tokenSpentLast24h: tokenSpent,
        });
    }
    /** Record a signed transaction in the spend window + audit. */
    async recordSignedTransaction(entry) {
        await this.spend.record({
            chainId: entry.chainId,
            from: entry.account.address,
            to: entry.recipient ?? entry.to,
            valueWei: entry.valueWei,
            txHash: entry.txHash,
            ...(entry.token !== undefined && entry.tokenAmount !== undefined ? { token: entry.token, tokenAmount: entry.tokenAmount } : {}),
        });
        await this.auditAppend('sign.broadcast', {
            accountId: entry.account.id,
            address: entry.account.address,
            chainId: entry.chainId,
            to: entry.to,
            valueWei: entry.valueWei,
            txHash: entry.txHash,
        });
    }
    /**
     * Record a signed off-chain payment authorization (EIP-3009 / x402) in the
     * spend window, so per-token daily caps and first-seen gates see it.
     */
    async recordSignedAuthorization(entry) {
        await this.spend.record({
            chainId: entry.chainId,
            from: entry.account.address,
            to: entry.recipient,
            valueWei: '0',
            token: entry.token,
            tokenAmount: entry.tokenAmount,
        });
    }
    /** Append an audit entry with secret scanning. */
    async auditAppend(kind, detail, secrets = []) {
        const entry = { ts: Date.now(), kind, detail };
        assertNoSecrets(entry, secrets);
        await this.audit.append(entry, secrets);
    }
    // ── persistence internals ───────────────────────────────────────────────
    keyPath(accountId) {
        return join(this.config.directory, 'keys', `${accountId}.json`);
    }
    async readAccountSecret(accountId, passphrase) {
        const raw = await readFile(this.keyPath(accountId), 'utf8');
        const file = JSON.parse(raw);
        if (file.accountId !== accountId)
            throw new Error(`key file ${accountId}.json carries account id ${file.accountId}`);
        await assertOwnerOnly(this.keyPath(accountId));
        const plain = await decryptSecret(file, passphrase);
        const secret = JSON.parse(plain);
        if (secret.privateKey === undefined)
            throw new Error(`key file ${accountId}.json has no private key`);
        return secret;
    }
    async persistAccount(meta, secret, passphrase) {
        const envelope = await encryptSecret(JSON.stringify(secret), passphrase, {
            aad: meta.id,
            ...(this.config.kdf !== undefined ? { kdf: this.config.kdf } : {}),
        });
        const file = {
            ...envelope,
            accountId: meta.id,
            address: meta.address,
            createdAt: meta.createdAt,
        };
        const keyPath = this.keyPath(meta.id);
        const tmp = `${keyPath}.tmp-${randomBytes(4).toString('hex')}`;
        await mkdir(join(this.config.directory, 'keys'), { recursive: true });
        await writeFile(tmp, `${JSON.stringify(file, undefined, 2)}\n`, { mode: 0o600 });
        await rename(tmp, keyPath);
        await assertOwnerOnly(keyPath);
        this.index = {
            ...this.index,
            accounts: [...this.index.accounts.filter((account) => account.id !== meta.id), { ...meta }],
            ...(this.index.activeAccountId === undefined ? { activeAccountId: meta.id } : {}),
            updatedAt: new Date().toISOString(),
        };
        await writeJsonPrivate(join(this.config.directory, 'vault.json'), this.index);
        // If unlocked, make the new account immediately usable.
        if (this.unlocked) {
            this.unlockedAccounts.set(meta.id, new UnlockedAccount(meta, secret));
        }
    }
}
/** Write JSON with 0600 perms via temp+rename. */
function parseVaultIndex(raw) {
    const index = raw;
    if (index?.version !== 1)
        throw new Error(`unsupported vault version ${String(index?.version)}`);
    return index;
}
async function writeJsonPrivate(path, value) {
    const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
    await writeFile(tmp, `${JSON.stringify(value, undefined, 2)}\n`, { mode: 0o600 });
    await rename(tmp, path);
    await assertOwnerOnly(path);
}
/** Reject files readable by group/other (POSIX only). */
async function assertOwnerOnly(path) {
    if (process.platform === 'win32')
        return;
    try {
        const info = await stat(path);
        if ((info.mode & 0o077) !== 0) {
            throw new Error(`wallet file ${path} is readable by group/other (mode ${info.mode.toString(8)}); refusing to use it. Run: chmod 600 "${path}"`);
        }
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return;
        throw error;
    }
}
function structuredPolicyClone(policy) {
    return JSON.parse(JSON.stringify(policy));
}
export { DecryptError, toChecksumAddress };
//# sourceMappingURL=vault.js.map