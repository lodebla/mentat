import { randomUUID } from 'node:crypto';
import { confirmQualityReport, expireQualityTelemetry, reserveQualityReport, type DatabaseConnection, type QualityTelemetryContext, type ReservedQualityReport } from '@mentat/db';
import { readLimits } from '../../../packages/instance/src/limits';
import { deploymentMode, telemetryDestination, telemetryInformationVersion } from '../../../packages/instance/src/telemetry';
import type { WorkerSlots } from './worker-slots';

/** A few reports per run (more only when a backlog exceeds the facts read at once), each request bounded in time like the other exporters. */
export const QUALITY_SENDING = Object.freeze({ reportsPerRun: 4, timeoutMs: 2_000 });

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
async function send(endpoint: string, body: ReservedQualityReport['body']): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, QUALITY_SENDING.timeoutMs);
  timeout.unref();
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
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
 * The periodic Quality work of the worker: outside any turn, in a background slot that gives way to interactive work. It builds the report of
 * the instance from the facts already saved, reserves it, sends it outside any transaction and confirms it. A failure of the collection
 * service withdraws the report: its facts wait for the next run, which builds a new one. It never reaches an operation of the learner.
 */
export async function runQualityTelemetry(database: DatabaseConnection, slots: WorkerSlots, now: () => Date): Promise<void> {
  const destination = telemetryDestination();
  if (destination === null) return;
  const endpoint = qualityEndpoint(destination);
  const context = (): QualityTelemetryContext => ({
    now: now(), destination, informationVersion: telemetryInformationVersion(), deploymentMode: deploymentMode(),
    minimumLearners: readLimits().qualityMinimumLearners, readBatch: readLimits().qualityReadBatch,
  });
  await slots.run({ jobId: randomUUID(), type: 'quality_telemetry', interactive: false }, async () => {
    await expireQualityTelemetry(database.pool, now());
    for (let run = 0; run < QUALITY_SENDING.reportsPerRun; run++) {
      const report = await reserveQualityReport(database.pool, context());
      if (report === null) return;
      const delivered = await send(endpoint, report.body);
      await confirmQualityReport(database.pool, context(), report.id, delivered);
      if (!delivered) return;
    }
  });
}
