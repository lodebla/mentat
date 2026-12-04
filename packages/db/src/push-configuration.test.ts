import { createECDH } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pushConfiguration, pushConfigurationProblem } from './push-configuration';

// FIXV08: keys or a contact the push services would refuse leave push off, and Diagnostica can say which variable is wrong.
function keyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  // 32 bytes, as the instance requires: Node drops the leading zeros of the private scalar (31 bytes once in 256).
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]).subarray(-32).toString('base64url') };
}

const keys = keyPair();
const valid = { MENTAT_PUSH_VAPID_PUBLIC_KEY: keys.publicKey, MENTAT_PUSH_VAPID_PRIVATE_KEY: keys.privateKey, MENTAT_PUSH_SUBJECT: 'mailto:operator@example.test' };

describe('pushConfiguration', () => {
  it('accepts a matching P-256 key pair with a mailto: or https: contact', () => {
    expect(pushConfiguration(valid)).toMatchObject({ publicKey: keys.publicKey, subject: 'mailto:operator@example.test', endpointOrigins: [] });
    expect(pushConfiguration({ ...valid, MENTAT_PUSH_SUBJECT: 'https://example.test/contact' })).not.toBeNull();
    expect(pushConfigurationProblem(valid)).toBeNull();
    expect(pushConfigurationProblem({})).toBe('not_configured');
  });

  it('leaves push off with keys that cannot sign, and says so', () => {
    for (const broken of [
      { ...valid, MENTAT_PUSH_VAPID_PRIVATE_KEY: keyPair().privateKey },
      { ...valid, MENTAT_PUSH_VAPID_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----' },
      { ...valid, MENTAT_PUSH_VAPID_PUBLIC_KEY: Buffer.alloc(65, 1).toString('base64url') },
    ]) {
      expect(pushConfiguration(broken)).toBeNull();
      expect(pushConfigurationProblem(broken)).toBe('invalid_keys');
    }
  });

  it('leaves push off with a contact that is not mailto: or https:', () => {
    const broken = { ...valid, MENTAT_PUSH_SUBJECT: 'operator@example.test' };
    expect(pushConfiguration(broken)).toBeNull();
    expect(pushConfigurationProblem(broken)).toBe('invalid_subject');
  });
});
