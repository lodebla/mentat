import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';
import type { PushConfiguration, PushSubscriptionTarget } from '@mentat/db';
import {
  EgressError, egressRequest, pushEndpointPolicy, testEgressBoundary,
  type Dialer, type EgressErrorCode, type EgressResponse, type Resolver,
} from '@mentat/egress';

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
const CONNECT_FAILURES: Readonly<Record<string, true>> = { ECONNREFUSED: true, EHOSTUNREACH: true, ENETUNREACH: true };

/** Egress refusals of a redirect: the push service answered, without accepting the notification. */
const REDIRECT_REFUSALS: Readonly<Partial<Record<EgressErrorCode, true>>> = { invalid_redirect: true, insecure_redirect: true, too_many_redirects: true };

function pushFailure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** The code of an egress failure, never its address: whether the push service can have received the request decides the outcome. */
function egressFailureCode(error: EgressError): string {
  if (error.code === 'aborted') return 'PUSH_NO_RESPONSE';
  if (error.code === 'dns_failed') return 'PUSH_UNREACHABLE';
  if (error.code === 'connect_failed') {
    // Certain only when no connection to any address of the service was established: the request never left.
    if (error.connected !== false) return 'PUSH_NO_RESPONSE';
    const cause = error.cause && typeof error.cause === 'object' && 'code' in error.cause ? error.cause.code : null;
    return typeof cause === 'string' && Object.hasOwn(CONNECT_FAILURES, cause) ? 'PUSH_UNREACHABLE' : 'PUSH_NO_RESPONSE';
  }
  if (REDIRECT_REFUSALS[error.code] || error.location !== undefined) return 'PUSH_REDIRECTED';
  return 'PUSH_ENDPOINT_NOT_ALLOWED';
}

/**
 * Hands one notification to the browser's push service through the single egress path (`@mentat/egress`: https, port 443, public
 * addresses only, no redirect), whatever the configured origins. Throws with only a code, never the endpoint:
 * - before any connection: `PUSH_INVALID_SUBSCRIPTION` (the subscription's keys cannot encrypt), `PUSH_INVALID_CONFIGURATION` (the
 *   instance's VAPID keys cannot sign), `PUSH_ENDPOINT_NOT_ALLOWED` (the egress checks refuse the endpoint), `PUSH_UNREACHABLE`;
 * - after: `HTTP_<status>` or `PUSH_REDIRECTED` when the service answered without accepting it, `PUSH_NO_RESPONSE` when the outcome
 *   is unknown.
 */
export async function sendWebPush(
  subscription: PushSubscriptionTarget,
  payload: string,
  configuration: PushConfiguration,
  boundary: { readonly resolver?: Resolver; readonly dialer?: Dialer } = testEgressBoundary(),
): Promise<void> {
  if (!URL.canParse(subscription.endpoint)) throw pushFailure('PUSH_ENDPOINT_NOT_ALLOWED', 'Push endpoint not allowed.');
  let body: Uint8Array;
  try {
    body = new Uint8Array(encryptPushPayload(payload, subscription));
  } catch {
    throw pushFailure('PUSH_INVALID_SUBSCRIPTION', 'The push subscription keys cannot be used.');
  }
  let authorization: string;
  try {
    authorization = vapidAuthorization(subscription.endpoint, configuration);
  } catch {
    throw pushFailure('PUSH_INVALID_CONFIGURATION', 'The VAPID keys of the instance cannot sign.');
  }
  let response: EgressResponse;
  try {
    response = await egressRequest(subscription.endpoint, {
      ...boundary,
      method: 'POST',
      body,
      // A notification is not repeated on another address of the service once a connection carried it.
      addressFallback: 'before_connection',
      hostPolicy: pushEndpointPolicy(configuration.endpointOrigins),
      headers: () => ({ authorization, 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: 'normal' }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof EgressError) throw pushFailure(egressFailureCode(error), 'Push delivery did not complete.');
    throw pushFailure('PUSH_NO_RESPONSE', 'Push delivery did not complete.');
  }
  response.body.destroy();
  if (response.status < 200 || response.status > 299) throw pushFailure(`HTTP_${response.status}`, 'Push delivery refused.');
}
