import { execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The system boundary `@mentat/egress` reads in test mode only: a scripted DNS, routes carrying a connection to an already verified
 * public `ip:443` to a local TLS origin, and the CA that origin's certificate is signed with.
 */
export interface TestEgressBoundary {
  readonly dnsServer: string;
  readonly routes: Readonly<Record<string, string>>;
  readonly caCertificatesFile: string;
}

export interface TestHttpsOrigin {
  readonly egress: TestEgressBoundary;
  close(): Promise<void>;
}

type Hosts = Readonly<Record<string, string | readonly string[]>>;

function dnsAnswer(query: Buffer, hosts: Hosts): Buffer {
  const labels: string[] = [];
  let offset = 12;
  while (query[offset] !== 0) {
    const length = query[offset]!;
    labels.push(query.subarray(offset + 1, offset + 1 + length).toString('ascii'));
    offset += length + 1;
  }
  const address = hosts[labels.join('.').toLowerCase()];
  const type = query.readUInt16BE(offset + 1);
  const answers = address === undefined || type !== 1 ? [] : typeof address === 'string' ? [address] : address;
  const records = answers.map((ip) => {
    const record = Buffer.alloc(16);
    record.writeUInt16BE(0xc00c, 0);
    record.writeUInt16BE(1, 2);
    record.writeUInt16BE(1, 4);
    record.writeUInt32BE(0, 6);
    record.writeUInt16BE(4, 10);
    ip.split('.').forEach((part, index) => { record[12 + index] = Number(part); });
    return record;
  });
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(address !== undefined ? 0x8180 : 0x8183, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(records.length, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  return Buffer.concat([header, query.subarray(12, offset + 5), ...records]);
}

/**
 * A local HTTPS origin reachable through the egress checks: `hosts` maps names to IPv4 addresses the scripted DNS returns (a public
 * one is routed to this origin; an internal one stays internal and is refused by the checks). The certificate covers every name.
 */
export async function createTestHttpsOrigin(hosts: Hosts, handler: RequestListener): Promise<TestHttpsOrigin> {
  const directory = mkdtempSync(join(tmpdir(), 'mentat-egress-origin-'));
  const keyPath = join(directory, 'origin.key');
  const certificatePath = join(directory, 'origin.pem');
  const names = Object.keys(hosts);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${names[0] ?? 'origin.example.test'}`,
    '-addext', `subjectAltName=${names.map((name) => `DNS:${name}`).join(',')}`, '-keyout', keyPath, '-out', certificatePath,
  ], { stdio: 'ignore' });
  const origin = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certificatePath) }, handler);
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const port = (origin.address() as AddressInfo).port;
  const dns = createSocket('udp4');
  dns.on('message', (query, remote) => dns.send(dnsAnswer(query, hosts), remote.port, remote.address));
  dns.bind(0, '127.0.0.1');
  await once(dns, 'listening');
  const routes = Object.fromEntries([...new Set(Object.values(hosts).flat())].map((ip) => [`${ip}:443`, `127.0.0.1:${port}`]));
  return {
    egress: { dnsServer: `127.0.0.1:${dns.address().port}`, routes, caCertificatesFile: certificatePath },
    close: async () => {
      origin.closeAllConnections();
      const closed = once(origin, 'close');
      origin.close();
      await closed;
      dns.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
