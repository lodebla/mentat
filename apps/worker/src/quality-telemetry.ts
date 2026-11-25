import { randomUUID } from 'node:crypto';
import { confirmQualityReport, expireQualityTelemetry, reserveQualityReport, type DatabaseConnection, type QualityTelemetryContext } from '@mentat/db';
import { readLimits } from '../../../packages/instance/src/limits';
import { deploymentMode, telemetryDestination, telemetryInformationVersion } from '../../../packages/instance/src/telemetry';
import { postTelemetry, telemetryEndpoint } from './telemetry-delivery';
import type { WorkerSlots } from './worker-slots';

/** A few reports per run (more only when a backlog exceeds the facts read at once), each request bounded in time like the other exporters. */
export const QUALITY_SENDING = Object.freeze({ reportsPerRun: 4, timeoutMs: 2_000 });

/**
 * The periodic Quality work of the worker: outside any turn, in a background slot that gives way to interactive work. It builds the report of
 * the instance from the facts already saved, reserves it, sends it outside any transaction to the Quality endpoint of the declared destination
 * (its origin with `/v1/quality`; the protocol of a real collection service, OpenTelemetry metrics §16.9, and its credentials are external
 * inputs: until they exist, a controlled HTTP collector only checks the payload) and confirms it. A failure of the collection service
 * withdraws the report: its facts wait for the next run, which builds a new one. It never reaches an operation of the learner.
 */
export async function runQualityTelemetry(database: DatabaseConnection, slots: WorkerSlots, now: () => Date): Promise<void> {
  const destination = telemetryDestination();
  if (destination === null) return;
  const endpoint = telemetryEndpoint(destination, '/v1/quality');
  const context = (): QualityTelemetryContext => ({
    now: now(), destination, informationVersion: telemetryInformationVersion(), deploymentMode: deploymentMode(),
    minimumLearners: readLimits().qualityMinimumLearners, readBatch: readLimits().qualityReadBatch,
  });
  await slots.run({ jobId: randomUUID(), type: 'quality_telemetry', interactive: false }, async () => {
    await expireQualityTelemetry(database.pool, now());
    for (let run = 0; run < QUALITY_SENDING.reportsPerRun; run++) {
      const report = await reserveQualityReport(database.pool, context());
      if (report === null) return;
      const outcome = await postTelemetry(endpoint, report.body, QUALITY_SENDING.timeoutMs);
      await confirmQualityReport(database.pool, context(), report.id, outcome);
      if (outcome !== 'delivered') return;
    }
  });
}
