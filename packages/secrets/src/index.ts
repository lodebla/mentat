import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** What a ciphertext is bound to: it cannot be replayed for another owner, kind or secret. */
export type SecretBinding = {
  readonly secretId: string;
  /** `instance` for credentials of the installation, `account` for personal ones. */
  readonly ownerKind: 'instance' | 'account';
  /** Account ID for personal credentials; the literal `instance` otherwise. */
  readonly ownerId: string;
  /** For example `provider_api_key`, `provider_oauth`, `git_token`. */
  readonly kind: string;
};

export type SealedSecret = {
  readonly keyId: string;
  /** base64: 12-byte nonce, ciphertext, 16-byte tag. */
  readonly ciphertext: string;
};

export type MasterKey = { readonly id: string; readonly key: Buffer; readonly createdAt: string };

/** One active key for new ciphertexts; during a rotation the previous key stays readable. */
export type Keyring = { readonly activeKeyId: string; readonly keys: readonly MasterKey[] };

export type KeyringState =
  | { readonly status: 'ready'; readonly keyring: Keyring }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable'; readonly reason: string };

/** A stored proof that a given key ID was the real key, without revealing it. */
export type KeyCheck = { readonly keyId: string; readonly value: string };

export type SecretErrorCode = 'key_missing' | 'key_wrong' | 'secret_corrupt';

export class SecretError extends Error {
  override readonly name = 'SecretError';
  constructor(readonly code: SecretErrorCode, message: string) {
    super(message);
  }
}

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const CHECK_PLAINTEXT = 'mentat-master-key-check-v1';

function seal(key: Buffer, aad: string, plaintext: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64');
}

function open(key: Buffer, aad: string, sealed: string): string | undefined {
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length < NONCE_BYTES + TAG_BYTES) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, NONCE_BYTES));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

function bindingAad(keyId: string, binding: SecretBinding): string {
  return JSON.stringify(['mentat-secret-v1', keyId, binding.ownerKind, binding.ownerId, binding.kind, binding.secretId]);
}

export function generateMasterKey(now: Date): MasterKey {
  return { id: randomUUID(), key: randomBytes(KEY_BYTES), createdAt: now.toISOString() };
}

export function sealSecret(keyring: Keyring, binding: SecretBinding, plaintext: string): SealedSecret {
  const active = keyring.keys.find((candidate) => candidate.id === keyring.activeKeyId);
  if (!active) throw new SecretError('key_missing', 'The active master key is not in the keyring.');
  return { keyId: active.id, ciphertext: seal(active.key, bindingAad(active.id, binding), plaintext) };
}

/**
 * Decrypts one secret. `check` is the stored proof for the secret's key ID: with it a wrong
 * key (`key_wrong`) is told apart from a single damaged ciphertext (`secret_corrupt`).
 */
export function openSecret(keyring: Keyring, binding: SecretBinding, sealed: SealedSecret, check: KeyCheck | undefined): string {
  const key = keyring.keys.find((candidate) => candidate.id === sealed.keyId);
  if (!key) throw new SecretError('key_missing', 'The master key that protects this secret is not available.');
  const plaintext = open(key.key, bindingAad(key.id, binding), sealed.ciphertext);
  if (plaintext !== undefined) return plaintext;
  if (check?.keyId === key.id && verifyKeyCheck(keyring, check) === 'ok') {
    throw new SecretError('secret_corrupt', 'This secret is damaged; the master key is correct.');
  }
  throw new SecretError('key_wrong', 'The master key does not match the one that protected this secret.');
}

export function createKeyCheck(key: MasterKey): KeyCheck {
  return { keyId: key.id, value: seal(key.key, `mentat-key-check-v1:${key.id}`, CHECK_PLAINTEXT) };
}

export function verifyKeyCheck(keyring: Keyring, check: KeyCheck): 'ok' | 'key_missing' | 'key_wrong' {
  const key = keyring.keys.find((candidate) => candidate.id === check.keyId);
  if (!key) return 'key_missing';
  return open(key.key, `mentat-key-check-v1:${key.id}`, check.value) === CHECK_PLAINTEXT ? 'ok' : 'key_wrong';
}

/** Starts a rotation: the new key becomes active, the old ones stay readable. */
export function withNewActiveKey(keyring: Keyring, key: MasterKey): Keyring {
  return { activeKeyId: key.id, keys: [...keyring.keys.filter((existing) => existing.id !== key.id), key] };
}

/** Completes a rotation: only the active key remains. */
export function withOnlyActiveKey(keyring: Keyring): Keyring {
  return { activeKeyId: keyring.activeKeyId, keys: keyring.keys.filter((key) => key.id === keyring.activeKeyId) };
}

type KeyFile = { version: 1; activeKeyId: string; keys: Array<{ id: string; key: string; createdAt: string }> };

/** Reads the master key file. Never creates or replaces a key. */
export function readKeyring(path: string): KeyringState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' };
    return { status: 'unreadable', reason: `The master key file cannot be read (${(cause as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
  try {
    const file = JSON.parse(text) as Partial<KeyFile>;
    if (file.version !== 1 || typeof file.activeKeyId !== 'string' || !Array.isArray(file.keys)) throw new Error('shape');
    const keys = file.keys.map((entry) => {
      const key = Buffer.from(entry.key, 'base64');
      if (typeof entry.id !== 'string' || key.length !== KEY_BYTES || typeof entry.createdAt !== 'string') throw new Error('key');
      return { id: entry.id, key, createdAt: entry.createdAt };
    });
    if (!keys.some((key) => key.id === file.activeKeyId)) throw new Error('active');
    return { status: 'ready', keyring: { activeKeyId: file.activeKeyId, keys } };
  } catch {
    return { status: 'unreadable', reason: 'The master key file is not a valid Mentat key file.' };
  }
}

/** Atomically writes the key file with owner-only permissions. */
export function writeKeyring(path: string, keyring: Keyring): void {
  const file: KeyFile = {
    version: 1,
    activeKeyId: keyring.activeKeyId,
    keys: keyring.keys.map((key) => ({ id: key.id, key: key.key.toString('base64'), createdAt: key.createdAt })),
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}
