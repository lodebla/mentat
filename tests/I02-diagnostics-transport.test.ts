import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { DiagnosticsExporter, DIAGNOSTICS_LIMITS } from '../packages/instance/src/diagnostics';

const source = '00000000-0000-4000-8000-000000000001';
const servers: Server[] = [];
const exporters: DiagnosticsExporter[] = [];
async function setup(mode: 'ok' | 'fail' | 'hang' = 'ok') {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (part: Buffer) => { body += part.toString(); });
    request.on('end', () => {
      bodies.push(body);
      if (mode !== 'hang') { response.writeHead(mode === 'ok' ? 200 : 503); response.end('{}'); }
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Collector did not bind.');
  let now = new Date('2026-01-01T00:00:00Z');
  let authorized = true;
  const exporter = new DiagnosticsExporter({ destination: `http://127.0.0.1:${address.port}`, now: () => now, authorize: async () => authorized });
  exporters.push(exporter);
  return { exporter, bodies, setNow: (value: Date) => { now = value; }, revoke: () => { authorized = false; } };
}
afterEach(async () => {
  for (const exporter of exporters.splice(0)) exporter.close();
  for (const server of servers.splice(0)) {
    if (!server.listening) continue;
    const closed = once(server, 'close');
    server.closeAllConnections(); server.close(); await closed;
  }
});

describe('I02 bounded background OTLP/HTTP boundary', () => {
  it('never starts HTTP during a turn and emits only closed numeric measurements afterwards', async () => {
    const { exporter, bodies } = await setup();
    exporter.enterTurn();
    exporter.enqueue(source, [{ metric: 'tutor.duration', value: 45 }]);
    await exporter.flush();
    expect(bodies).toEqual([]);
    exporter.leaveTurn();
    await exporter.flush();
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!)).toHaveProperty('resourceMetrics');
    expect(bodies[0]).not.toContain(source);
  });

  it('bounds the queue including an in-flight batch, drops excess and times out a stuck collector', async () => {
    const { exporter, bodies } = await setup('hang');
    for (let i = 0; i < DIAGNOSTICS_LIMITS.capacity; i++) exporter.enqueue(source, [{ metric: 'tokens.input', value: i }]);
    const pending = exporter.flush();
    await expect.poll(() => bodies.length).toBe(1);
    for (let i = 0; i < 1_000; i++) exporter.enqueue(source, [{ metric: 'tokens.input', value: i }]);
    expect(exporter.statistics).toMatchObject({ buffered: 256, dropped: 1_000 });
    await pending;
    expect(exporter.statistics).toMatchObject({ buffered: 256, failedBatches: 1 });
  });

  it('retries with the original expiry, then drops at exactly 90 days instead of extending retention', async () => {
    const { exporter, bodies, setNow } = await setup('fail');
    exporter.enqueue(source, [{ metric: 'worker.errors', value: 1 }]);
    await exporter.flush();
    setNow(new Date('2026-03-31T23:59:59Z'));
    await exporter.flush();
    const expiry = (body: string) => JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics[0].gauge.dataPoints[0].attributes;
    expect(expiry(bodies[0]!)).toEqual(expiry(bodies[1]!));
    expect(bodies[0]).toContain('1775001600000000000'); // 2026-04-01, original creation + 90 days
    setNow(new Date('2026-04-01T00:00:00Z'));
    await exporter.flush();
    expect(bodies).toHaveLength(2);
    expect(exporter.statistics.buffered).toBe(0);
  });

  it('drops queued records on revocation or source erasure before retry and refuses invalid destinations', async () => {
    const { exporter, bodies, revoke } = await setup('fail');
    exporter.enqueue(source, [{ metric: 'provider.errors', value: 1 }]);
    await exporter.flush();
    revoke();
    await exporter.flush();
    expect(bodies).toHaveLength(1);
    expect(exporter.statistics.buffered).toBe(0);
    const disabled = new DiagnosticsExporter({ destination: null, now: () => new Date(), authorize: async () => true });
    exporters.push(disabled);
    disabled.enqueue(source, [{ metric: 'worker.jobs', value: 1 }]);
    await disabled.flush();
    expect(disabled.statistics.buffered).toBe(0);
    expect(() => new DiagnosticsExporter({ destination: 'https://user:secret@example.test', now: () => new Date(), authorize: async () => true })).toThrow();
  });

  it('keeps unreachable collection best-effort and rejects free-form payloads before buffering', async () => {
    const { exporter } = await setup();
    exporter.enqueue(source, [{ metric: 'tokens.input', value: 1, secret: 'sk-private' }]);
    expect(exporter.statistics.buffered).toBe(0);
    const server = servers.at(-1)!;
    const closed = once(server, 'close');
    server.close();
    await closed;
    exporter.enqueue(source, [{ metric: 'worker.jobs', value: 1 }]);
    await exporter.flush();
    expect(exporter.statistics).toMatchObject({ buffered: 1, failedBatches: 1 });
  });
});
