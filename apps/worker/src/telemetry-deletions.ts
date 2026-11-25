import { randomUUID } from 'node:crypto';
import { processTelemetryDeletions, type DatabaseConnection } from '@mentat/db';
import { telemetryDestination } from '../../../packages/instance/src/telemetry';
import { postTelemetry, telemetryEndpoint } from './telemetry-delivery';
import type { WorkerSlots } from './worker-slots';

const DELETION_TIMEOUT_MS = 2_000;

/**
 * The deletion requests of the telemetry copies (I16), in the same background slot as the other telemetry works and before them: the
 * local removal of the learners' requests, then one request per collector to `<origin>/v1/deletions` with the pseudonymous identifiers
 * only. A 2xx answer is an acceptance, never a confirmation. Also without a declared destination the local removal runs.
 */
export async function runTelemetryDeletions(database: DatabaseConnection, slots: WorkerSlots, now: () => Date): Promise<void> {
  await slots.run({ jobId: randomUUID(), type: 'telemetry_deletion', interactive: false }, async () => {
    await processTelemetryDeletions(database.pool, {
      now, destination: telemetryDestination(),
      send: (destination, body) => {
        let endpoint: string;
        try {
          endpoint = telemetryEndpoint(destination, '/v1/deletions');
        } catch {
          return Promise.resolve('refused');
        }
        return postTelemetry(endpoint, body, DELETION_TIMEOUT_MS);
      },
    });
  });
}
