import { randomUUID } from 'node:crypto';
import {
  markContentCopiesRefused, markContentCopiesSent, markContentCopiesUncertain, prepareContentCopies, takeContentCopies,
  type ContentTelemetryContext, type DatabaseConnection,
} from '@mentat/db';
import { deploymentMode, telemetryDestination, telemetryInformationVersion } from '../../../packages/instance/src/telemetry';
import { postTelemetry, telemetryEndpoint } from './telemetry-delivery';
import type { WorkerSlots } from './worker-slots';

/** One batch of copies per request, a few requests per run, each bounded in time like the Diagnostics exporter. */
export const CONTENT_SENDING = Object.freeze({ batchSize: 32, batchesPerRun: 8, timeoutMs: 2_000 });

/**
 * The periodic Content work of the worker: outside any turn, in a background slot that gives way to interactive work. It prepares
 * the copies from what is already saved, then sends what the current consent still allows to the Content endpoint of the declared
 * destination (its origin with `/v1/content`; the format and the protocol of a real collection service are external inputs, §16.9:
 * until they exist, a controlled HTTP collector only checks the payload). A failure of the collection service is retried at the next
 * run with the same copies and the same expiry; it never reaches an operation of the learner.
 */
export async function runContentTelemetry(database: DatabaseConnection, slots: WorkerSlots, now: () => Date): Promise<void> {
  const destination = telemetryDestination();
  if (destination === null) return;
  const endpoint = telemetryEndpoint(destination, '/v1/content');
  const context = (): ContentTelemetryContext => ({
    now: now(), destination, informationVersion: telemetryInformationVersion(), deploymentMode: deploymentMode(),
  });
  await slots.run({ jobId: randomUUID(), type: 'content_telemetry', interactive: false }, async () => {
    await prepareContentCopies(database.pool, context());
    for (let batch = 0; batch < CONTENT_SENDING.batchesPerRun; batch++) {
      const copies = await takeContentCopies(database.pool, context(), CONTENT_SENDING.batchSize);
      if (copies.length === 0) return;
      const ids = copies.map(({ id }) => id);
      const outcome = await postTelemetry(endpoint, { level: 'content', records: copies.map(({ record }) => record) }, CONTENT_SENDING.timeoutMs);
      if (outcome === 'refused') await markContentCopiesRefused(database.pool, ids);
      if (outcome === 'uncertain') await markContentCopiesUncertain(database.pool, ids, now());
      if (outcome !== 'delivered') return;
      await markContentCopiesSent(database.pool, ids, now());
    }
  });
}
