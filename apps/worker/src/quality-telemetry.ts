import { randomUUID } from 'node:crypto';
import { prepareQualityAggregates, sendQualityAggregates, type DatabaseConnection, type QualityTelemetryContext } from '@mentat/db';
import type { QualityRecord } from '@mentat/engine';
import { deploymentMode, telemetryDestination, telemetryInformationVersion } from '../../../packages/instance/src/telemetry';
import type { WorkerSlots } from './worker-slots';

/** A few preparations per request and requests per run, each bounded in time like the other exporters. */
export const QUALITY_SENDING = Object.freeze({ batchSize: 16, batchesPerRun: 8, timeoutMs: 2_000 });

/**
 * The Quality endpoint of the declared destination: its origin with `/v1/quality`. The protocol of a real collection service (OpenTelemetry
 * metrics, §16.9) and its credentials are external inputs: until they exist, a controlled HTTP collector only checks the payload.
 */
export function qualityEndpoint(destination: string): string {
  const url = new URL(destination);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Quality telemetry requires a credential-free HTTP(S) destination.');
  }
  return new URL('/v1/quality', url.origin).href;
}

/** True only for a 2xx answer; whatever the collector answers is never read, so nothing received changes the product. */
async function send(endpoint: string, records: readonly QualityRecord[]): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, QUALITY_SENDING.timeoutMs);
  timeout.unref();
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'quality', records }),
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
 * The periodic Quality work of the worker: outside any turn, in a background slot that gives way to interactive work. It aggregates the facts
 * already saved, then sends what the current decisions still allow. A failure of the collection service is retried at the next run with the
 * same aggregates and the same expiry; it never reaches an operation of the learner.
 */
export async function runQualityTelemetry(database: DatabaseConnection, slots: WorkerSlots, now: () => Date): Promise<void> {
  const destination = telemetryDestination();
  if (destination === null) return;
  const endpoint = qualityEndpoint(destination);
  const context = (): QualityTelemetryContext => ({
    now: now(), destination, informationVersion: telemetryInformationVersion(), deploymentMode: deploymentMode(),
  });
  await slots.run({ jobId: randomUUID(), type: 'quality_telemetry', interactive: false }, async () => {
    await prepareQualityAggregates(database.pool, context());
    for (let batch = 0; batch < QUALITY_SENDING.batchesPerRun; batch++) {
      const outcome = await sendQualityAggregates(database.pool, context(), QUALITY_SENDING.batchSize, (records) => send(endpoint, records));
      if (outcome.sent === 0) return;
    }
  });
}
