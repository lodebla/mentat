import { execFileSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PushConfiguration } from '@mentat/db';
import type { Dialer, Resolver } from '@mentat/egress';
import { sendWebPush } from './web-push';

// FIXV08: the push endpoint is chosen by a learner, so it is called only through the egress checks; errors raised before any request
// (an invalid key of the instance or of the subscription) are certain and say which side is wrong.
function keyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  // 32 bytes, as the instance requires: Node drops the leading zeros of the private scalar (31 bytes once in 256).
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]).subarray(-32).toString('base64url') };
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

// FIX2V08: a push service reachable on several addresses. A notification whose request a connection carried is never sent again on
// another address, and its outcome stays unknown whatever happens next; only a connection that was never established moves on.
describe('sendWebPush on a host with several addresses', () => {
  const FIRST = '93.184.216.34';
  const SECOND = '151.101.1.69';
  const endpoint = 'https://push.example.test/push/device';
  let service: HttpsServer;
  let certificate = '';
  /** Requests the service read, by the address the worker dialled; the next `drop` requests are read and then cut without an answer. */
  let received: string[] = [];
  let drop = 0;
  let refused: Record<string, true> = {};
  const resolver: Resolver = async () => [FIRST, SECOND];
  let servicePort = 0;
  const dialled = new Map<number, string>();
  const dialer: Dialer = ({ address, servername }) => {
    if (refused[address]) return tlsConnect({ host: '127.0.0.1', port: 1 });
    const socket = tlsConnect({ host: '127.0.0.1', port: servicePort, servername, ca: certificate });
    socket.once('secureConnect', () => { dialled.set(socket.localPort ?? 0, address); });
    return socket;
  };

  beforeAll(async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mentat-web-push-'));
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=push.example.test',
        '-addext', 'subjectAltName=DNS:push.example.test', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
      ], { stdio: 'ignore' });
      certificate = readFileSync(join(directory, 'cert.pem'), 'utf8');
      service = createHttpsServer({ key: readFileSync(join(directory, 'key.pem')), cert: certificate }, (request, response) => {
        request.resume();
        request.once('end', () => {
          received.push(dialled.get(request.socket.remotePort ?? 0) ?? 'unknown');
          if (drop > 0) {
            drop -= 1;
            request.socket.destroy();
            return;
          }
          response.writeHead(201).end();
        });
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('The push service did not bind.');
    servicePort = address.port;
  });

  beforeEach(() => {
    received = [];
    drop = 0;
    refused = {};
    dialled.clear();
  });

  afterAll(async () => {
    const closed = once(service, 'close');
    service.close();
    await closed;
  });

  it('never sends a notification again on another address once a connection carried it: unknown outcome', async () => {
    drop = 1;
    expect(await failureCode(sendWebPush({ endpoint, keys }, '{}', configuration, { resolver, dialer }))).toBe('PUSH_NO_RESPONSE');
    expect(received).toEqual([FIRST]);
  });

  it('keeps the outcome unknown when the next address could not even be reached', async () => {
    drop = 1;
    refused = { [SECOND]: true };
    expect(await failureCode(sendWebPush({ endpoint, keys }, '{}', configuration, { resolver, dialer }))).toBe('PUSH_NO_RESPONSE');
    expect(received).toEqual([FIRST]);
  });

  it('moves to the next address when the first could not be reached, and delivers once', async () => {
    refused = { [FIRST]: true };
    await sendWebPush({ endpoint, keys }, '{}', configuration, { resolver, dialer });
    expect(received).toEqual([SECOND]);
  });

  it('is certainly not delivered when no address could be reached', async () => {
    refused = { [FIRST]: true, [SECOND]: true };
    expect(await failureCode(sendWebPush({ endpoint, keys }, '{}', configuration, { resolver, dialer }))).toBe('PUSH_UNREACHABLE');
    expect(received).toEqual([]);
  });
});
