import { createECDH, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PushConfiguration } from '@mentat/db';
import { sendWebPush } from './web-push';

// FIXV08: the push endpoint is chosen by a learner, so it is called only through the egress checks; errors raised before any request
// (an invalid key of the instance or of the subscription) are certain and say which side is wrong.
function keyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: ecdh.getPrivateKey().toString('base64url') };
}

const configuration: PushConfiguration = { ...keyPair(), subject: 'mailto:operator@example.test', endpointOrigins: [] };
const keys = { p256dh: keyPair().publicKey, auth: randomBytes(16).toString('base64url') };

/** The code the delivery failed with. */
async function failureCode(promise: Promise<void>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  }
  throw new Error('The delivery did not fail.');
}

describe('sendWebPush', () => {
  let internal: Server;
  let port = 0;
  let connections = 0;

  beforeAll(async () => {
    internal = createServer((socket) => { connections += 1; socket.destroy(); });
    internal.listen(0, '127.0.0.1');
    await once(internal, 'listening');
    const address = internal.address();
    if (!address || typeof address === 'string') throw new Error('The internal service did not bind.');
    port = address.port;
  });

  afterAll(async () => {
    const closed = once(internal, 'close');
    internal.close();
    await closed;
  });

  it('never connects to an internal address, even when the instance allows any https push service', async () => {
    for (const endpoint of [`https://127.0.0.1:${port}/push/x`, 'https://127.0.0.1/push/x', 'https://[::1]/push/x', 'http://push.example.test/push/x']) {
      const code = await failureCode(sendWebPush({ endpoint, keys }, '{}', configuration));
      expect({ endpoint, code }).toEqual({ endpoint, code: 'PUSH_ENDPOINT_NOT_ALLOWED' });
    }
    expect(connections).toBe(0);
  });

  it('reports an invalid subscription key as certain, before any request', async () => {
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url');
    expect(await failureCode(sendWebPush({ endpoint: `https://127.0.0.1:${port}/push/x`, keys: { ...keys, p256dh: offCurve } }, '{}', configuration)))
      .toBe('PUSH_INVALID_SUBSCRIPTION');
    expect(connections).toBe(0);
  });

  it('reports an invalid VAPID key of the instance as certain, before any request', async () => {
    expect(await failureCode(sendWebPush({ endpoint: `https://127.0.0.1:${port}/push/x`, keys }, '{}', { ...configuration, privateKey: 'not-a-key' })))
      .toBe('PUSH_INVALID_CONFIGURATION');
    expect(connections).toBe(0);
  });
});
