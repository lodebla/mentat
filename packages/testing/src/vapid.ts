import { createECDH } from 'node:crypto';

/**
 * The instance's VAPID key pair (P-256) in base64url, as an administrator would generate it: a 65-byte uncompressed public key and a
 * 32-byte private key. Node returns the private scalar without its leading zeros (31 bytes once in 256), which the instance refuses.
 */
export function vapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const privateKey = Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]).subarray(-32);
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: privateKey.toString('base64url') };
}
