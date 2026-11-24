import { randomUUID } from 'node:crypto';
import { markContentCopiesSent, prepareContentCopies, takeContentCopies, type ContentTelemetryContext, type DatabaseConnection } from '@mentat/db';
import { deploymentMode, telemetryDestination, telemetryInformationVersion } from '../../../packages/instance/src/telemetry';
import type { WorkerSlots } from './worker-slots';

/** One batch of copies per request, a few requests per run, each bounded in time like the Diagnostics exporter. */
export const CONTENT_SENDING = Object.freeze({ batchSize: 32, batchesPerRun: 8, timeoutMs: 2_000 });

/**
 * The Content endpoint of the declared destination: its origin with `/v1/content`. The format and the protocol of a real collection
 * service are external inputs (§16.9): until they exist, a controlled HTTP collector only checks the payload.
 */
export function contentEndpoint(destination: string): string {
  const url = new URL(destination);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Content telemetry requires a credential-free HTTP(S) destination.');
  }
  return new URL('/v1/content', url.origin).href;
}

async function send(endpoint: string, records: readonly Record<string, unknown>[]): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, CONTENT_SENDING.timeoutMs);
  timeout.unref();
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'content', records }),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The periodic Content work of the worker: outside any turn, in a background slot that gives way to interactive work. It prepares
 * the copies from what is already saved, then sends what the current consent still allows. A failure of the collection service is
 * retried at the next run with the same copies and the same expiry; it never reaches an operation of the learner.
 */
export async function runContentTelemetry(database: DatabaseConnection, slots: WorkerSlots, now: () => Date): Promise<void> {
  const destination = telemetryDestination();
  if (destination === null) return;
  const endpoint = contentEndpoint(destination);
  const context = (): ContentTelemetryContext => ({
    now: now(), destination, informationVersion: telemetryInformationVersion(), deploymentMode: deploymentMode(),
  });
  await slots.run({ jobId: randomUUID(), type: 'content_telemetry', interactive: false }, async () => {
    await prepareContentCopies(database.pool, context());
    for (let batch = 0; batch < CONTENT_SENDING.batchesPerRun; batch++) {
      const copies = await takeContentCopies(database.pool, context(), CONTENT_SENDING.batchSize);
      if (copies.length === 0 || !await send(endpoint, copies.map(({ record }) => record))) return;
      await markContentCopiesSent(database.pool, copies.map(({ id }) => id), now());
    }
  });
}
