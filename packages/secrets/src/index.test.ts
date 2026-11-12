import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createKeyCheck,
  generateMasterKey,
  openSecret,
  readKeyring,
  sealSecret,
  SecretError,
  verifyKeyCheck,
  withNewActiveKey,
  withOnlyActiveKey,
  writeKeyring,
  type Keyring,
  type SecretBinding,
} from './index';

const now = new Date('2026-11-12T10:00:00.000Z');
const binding: SecretBinding = { secretId: 'secret-1', ownerKind: 'account', ownerId: 'account-a', kind: 'git_token' };

function ring(): Keyring {
  const key = generateMasterKey(now);
  return { activeKeyId: key.id, keys: [key] };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof SecretError) return error.code;
    throw error;
  }
  return 'no-error';
}

describe('secret sealing', () => {
  it('returns the plaintext only for the same key, owner, kind and secret', () => {
    const keyring = ring();
    const check = createKeyCheck(keyring.keys[0]!);
    const sealed = sealSecret(keyring, binding, 'ghp_example');
    expect(sealed.ciphertext).not.toContain('ghp_example');
    expect(openSecret(keyring, binding, sealed, check)).toBe('ghp_example');
    for (const other of [
      { ...binding, ownerId: 'account-b' },
      { ...binding, ownerKind: 'instance' as const },
      { ...binding, kind: 'provider_api_key' },
      { ...binding, secretId: 'secret-2' },
    ]) {
      expect(codeOf(() => openSecret(keyring, other, sealed, check))).toBe('secret_corrupt');
    }
  });

  it('never produces the same ciphertext twice', () => {
    const keyring = ring();
    expect(sealSecret(keyring, binding, 'same').ciphertext).not.toBe(sealSecret(keyring, binding, 'same').ciphertext);
  });

  it('tells a missing key, a wrong key and one damaged secret apart', () => {
    const keyring = ring();
    const key = keyring.keys[0]!;
    const check = createKeyCheck(key);
    const sealed = sealSecret(keyring, binding, 'value');

    expect(codeOf(() => openSecret(ring(), binding, sealed, check))).toBe('key_missing');

    const impostor: Keyring = { activeKeyId: key.id, keys: [{ ...generateMasterKey(now), id: key.id }] };
    expect(verifyKeyCheck(impostor, check)).toBe('key_wrong');
    expect(codeOf(() => openSecret(impostor, binding, sealed, check))).toBe('key_wrong');

    const raw = Buffer.from(sealed.ciphertext, 'base64');
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
    const damaged = { ...sealed, ciphertext: raw.toString('base64') };
    expect(verifyKeyCheck(keyring, check)).toBe('ok');
    expect(codeOf(() => openSecret(keyring, binding, damaged, check))).toBe('secret_corrupt');
    expect(codeOf(() => openSecret(keyring, binding, { ...sealed, ciphertext: 'AAAA' }, check))).toBe('secret_corrupt');
  });

  it('keeps old secrets readable during a rotation and drops the old key at completion', () => {
    const before = ring();
    const oldSecret = sealSecret(before, binding, 'old');
    const oldCheck = createKeyCheck(before.keys[0]!);
    const next = generateMasterKey(now);
    const during = withNewActiveKey(before, next);

    expect(openSecret(during, binding, oldSecret, oldCheck)).toBe('old');
    const reSealed = sealSecret(during, binding, openSecret(during, binding, oldSecret, oldCheck));
    expect(reSealed.keyId).toBe(next.id);

    const after = withOnlyActiveKey(during);
    expect(after.keys.map((key) => key.id)).toEqual([next.id]);
    expect(openSecret(after, binding, reSealed, createKeyCheck(next))).toBe('old');
    expect(codeOf(() => openSecret(after, binding, oldSecret, oldCheck))).toBe('key_missing');
  });
});

describe('master key file', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'mentat-secrets-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('round-trips a keyring through an owner-only file', () => {
    const path = join(directory, 'keys', 'master.key');
    const keyring = withNewActiveKey(ring(), generateMasterKey(now));
    writeKeyring(path, keyring);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const state = readKeyring(path);
    expect(state.status).toBe('ready');
    if (state.status !== 'ready') return;
    expect(state.keyring.activeKeyId).toBe(keyring.activeKeyId);
    const sealed = sealSecret(keyring, binding, 'value');
    expect(openSecret(state.keyring, binding, sealed, undefined)).toBe('value');
  });

  it('reports an absent file without creating one', () => {
    const path = join(directory, 'master.key');
    expect(readKeyring(path)).toEqual({ status: 'absent' });
    expect(() => readFileSync(path)).toThrow();
  });

  it.each(['', 'not json', '{"version":1,"activeKeyId":"x","keys":[]}', '{"version":1,"activeKeyId":"x","keys":[{"id":"x","key":"c2hvcnQ=","createdAt":"2026-01-01T00:00:00.000Z"}]}'])(
    'reports the damaged file %j as unreadable without exposing its content',
    (content) => {
      const path = join(directory, 'master.key');
      writeFileSync(path, content);
      const state = readKeyring(path);
      expect(state.status).toBe('unreadable');
      if (state.status === 'unreadable' && content !== '') expect(state.reason).not.toContain(content);
    },
  );
});
