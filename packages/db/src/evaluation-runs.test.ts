// SQL2: the attempts of an evaluation run carry their provisional text, as their record type says. `pnpm sql:check` found the query of
// `listEvaluationAttempts` reading none of the `partial_text*` columns, so the records had `partialTextRetracted: undefined`.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestEnvironment, type TestEnvironment } from '../../testing/src/index';
import { createEvaluationAttempt, listEvaluationAttempts } from './evaluation-runs';
import { recordProviderAttemptPartialText } from './provider-verifications';

let environment: TestEnvironment;
let pool: Pool;

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  // The attempt alone is the subject: its evaluation run, work and model configuration are not created, so this connection skips the
  // foreign-key triggers (session_replication_role = replica, allowed to the admin user of the test database). CHECKs still apply.
  pool = new Pool({ connectionString: environment.databaseUrl, options: '-c session_replication_role=replica' });
});

afterAll(async () => {
  await pool?.end();
  await environment?.close();
});

it('lists the attempts of an evaluation run with their provisional text', async () => {
  const runId = randomUUID();
  const providerAttemptId = randomUUID();
  const savedAt = new Date('2026-01-02T03:04:06.000Z');
  await createEvaluationAttempt(pool, {
    providerAttemptId,
    lease: { workId: randomUUID(), token: randomUUID(), runId, exerciseId: randomUUID(), accountId: randomUUID(), projectId: randomUUID(), exerciseVersion: 1 },
    modelConfigId: 'reviewer-model',
    role: 'reviewer',
    attemptNumber: 1,
    startedAt: new Date('2026-01-02T03:04:05.000Z'),
  });
  await recordProviderAttemptPartialText(pool, { providerAttemptId, text: 'Risposta parziale', savedAt });

  expect(await listEvaluationAttempts(pool, runId)).toEqual([
    expect.objectContaining({ providerAttemptId, partialText: 'Risposta parziale', partialTextAt: savedAt, partialTextRetracted: false }),
  ]);
});
