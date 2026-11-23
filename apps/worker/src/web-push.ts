import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';
import type { PushConfiguration, PushSubscriptionTarget } from '@mentat/db';

const RECORD_SIZE = 4096;

/** RFC 8291 (aes128gcm): the payload encrypted for the browser's key and auth secret, in a single record. */
export function encryptPushPayload(payload: string, subscription: PushSubscriptionTarget): Buffer {
  const browserKey = Buffer.from(subscription.keys.p256dh, 'base64url');
  const authSecret = Buffer.from(subscription.keys.auth, 'base64url');
  const ecdh = createECDH('prime256v1');
  const serverKey = ecdh.generateKeys();
  const secret = ecdh.computeSecret(browserKey);
  const ikm = Buffer.from(hkdfSync('sha256', secret, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), browserKey, serverKey]), 32));
  const salt = randomBytes(16);
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(serverKey.length, 20);
  return Buffer.concat([header, serverKey, ciphertext]);
}

/** RFC 8292: the VAPID authorization of the instance for the push service of the endpoint (valid 12 hours of real time). */
export function vapidAuthorization(endpoint: string, configuration: PushConfiguration): string {
  const publicKey = Buffer.from(configuration.publicKey, 'base64url');
  const privateKey = createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: configuration.privateKey, x: publicKey.subarray(1, 33).toString('base64url'), y: publicKey.subarray(33, 65).toString('base64url') },
  });
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: configuration.subject })).toString('base64url');
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${header}.${claims}.${signature}, k=${configuration.publicKey}`;
}

/** Network failures that happen before any request reaches the push service. */
const CONNECT_FAILURES: Readonly<Record<string, true>> = { ECONNREFUSED: true, ENOTFOUND: true, EAI_AGAIN: true, EHOSTUNREACH: true, ENETUNREACH: true };

/**
 * Hands one notification to the browser's push service; throws with only a code, never the endpoint: `HTTP_<status>` when the service
 * answered without accepting it, `PUSH_UNREACHABLE` when no request reached it, `PUSH_NO_RESPONSE` when the outcome is unknown.
 */
export async function sendWebPush(subscription: PushSubscriptionTarget, payload: string, configuration: PushConfiguration): Promise<void> {
  let response: Response;
  try {
    response = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidAuthorization(subscription.endpoint, configuration),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: '86400',
        urgency: 'normal',
      },
      body: new Uint8Array(encryptPushPayload(payload, subscription)),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    const cause = error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause ? error.cause.code : null;
    throw Object.assign(new Error('Push delivery did not complete.'), { code: typeof cause === 'string' && Object.hasOwn(CONNECT_FAILURES, cause) ? 'PUSH_UNREACHABLE' : 'PUSH_NO_RESPONSE' });
  }
  await response.body?.cancel();
  if (!response.ok) throw Object.assign(new Error('Push delivery refused.'), { code: `HTTP_${response.status}` });
}
