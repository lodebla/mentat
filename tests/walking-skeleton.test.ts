import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId, type MentatApiError } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let cookie = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function clientAtCurrentAddress(): MentatClient {
  if (!environment.baseUrl) throw new Error('The test web server is not running.');
  return new MentatClient({ baseUrl: environment.baseUrl, fetch: authenticatedFetch });
}

/** Reads until the whole `eventName` frame (data line included) has arrived, then closes the stream. */
async function waitForSseEvent(response: Response, controller: AbortController, eventName: string): Promise<string> {
  if (!response.body) throw new Error('The SSE response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  const marker = `event: ${eventName}\n`;
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    for (;;) {
      const start = transcript.indexOf(marker);
      if (start !== -1 && transcript.includes('\n\n', start)) return transcript;
      const next = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (next.done) throw new Error(`The ${eventName} event was not received. Stream: ${transcript}`);
      transcript += decoder.decode(next.value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

/** The account row can be locked as a deactivation does (bounded wait): no request left a transaction open on it. */
async function expectAccountLockable(email: string): Promise<void> {
  const database = createDatabase(environment.databaseUrl);
  const connection = await database.pool.connect();
  try {
    await connection.query('BEGIN');
    await connection.query("SET LOCAL lock_timeout = '5s'");
    const locked = await connection.query('SELECT id FROM accounts WHERE lower(email) = $1 FOR NO KEY UPDATE', [email]);
    expect(locked.rowCount).toBe(1);
  } finally {
    await connection.query('ROLLBACK').catch(() => undefined);
    connection.release();
    await database.pool.end();
  }
}

async function liveJobCount(database: DatabaseConnection, receipt: AcceptedReceipt): Promise<number> {
  if (!receipt.workId) throw new Error('The receipt names no work.');
  const jobs = await database.pool.query<{ count: string }>(
    "SELECT count(*) FROM pgboss.job WHERE data->>'workId' = $1 AND state IN ('created', 'retry', 'active')",
    [receipt.workId],
  );
  return Number(jobs.rows[0]?.count);
}

async function eventTypes(client: MentatClient, projectId: string): Promise<string[]> {
  return (await client.getProjectEventHistory(projectId, undefined, 100)).events.map(({ type }) => type);
}

describe('walking skeleton public API and CLI', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  }, 90_000);

  afterAll(async () => {
    if (!environment) return;
    const buildDirectory = resolve(process.cwd(), 'apps/web', `.next-test-${environment.databaseName}`);
    await environment.close();
    expect(existsSync(buildDirectory)).toBe(false);
  }, 30_000);

  it('protects access, accepts a command, completes it through the worker, streams the fact, and remains idempotent after restart', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const anonymous = await fetch(`${baseUrl}/api/projects`);
    expect(anonymous.status, environment.logs).toBe(401);

    const code = await createBootstrapCode(environment);
    const client = clientAtCurrentAddress();
    const bootstrapResult = await client.bootstrap({ code, email: 'first@example.test', password: 'a-long-test-password', birthYear: 1990 });
    if ('message' in bootstrapResult) throw new Error(bootstrapResult.message);
    const account = bootstrapResult;
    expect(account.email).toBe('first@example.test');
    expect(cookie).toContain('mentat_session=');
    await expect(client.getSession()).resolves.toEqual(account);
    const initialPreferences = await client.getTelemetryPreferences();
    expect(initialPreferences).toMatchObject({
      birthYearRequired: false,
      destination: null,
      requiresChoice: true,
      authorized: { diagnostics: false, quality: false, content: false },
    });
    const savedPreferences = await client.saveTelemetryPreferences({
      account: { quality: true, content: false },
      instance: { diagnostics: true, quality: true, content: false },
    });
    expect(savedPreferences).toMatchObject({
      requiresChoice: false,
      destination: null,
      authorized: { diagnostics: false, quality: false, content: false },
    });

    const commandId = newCommandId();
    const topic = 'Distributed systems';
    const goal = {
      expectedKnowledge: 'How replicated logs remain consistent.',
      expectedCapabilities: 'Diagnose a split-brain failure.',
    };

    expect(commandId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    const command = { commandId, topic, goal };
    const receipt = await client.createProject(command);
    expect(receipt.status).toBe('accepted');
    expect(receipt.commandId).toBe(commandId);
    expect(receipt.seq).toBe(1);
    expect(receipt.refs).toEqual({ projectId: receipt.projectId });

    const controller = new AbortController();
    const stream = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=${receipt.seq}`,
      { signal: controller.signal },
    );
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const transcript = await waitForSseEvent(stream, controller, 'project_created');
    expect(transcript).toContain('retry: 3000');
    expect(transcript).toContain('"type":"project_created"');
    expect(transcript).toContain('"topic":"Distributed systems"');
    expect(transcript).toContain('"expectedKnowledge":"How replicated logs remain consistent."');
    expect(transcript).toContain('"expectedCapabilities":"Diagnose a split-brain failure."');
    const replayController = new AbortController();
    const replay = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=0`,
      { signal: replayController.signal },
    );
    const replayTranscript = await waitForSseEvent(replay, replayController, 'project_created');
    expect(replayTranscript).toContain('event: project_creation_accepted');
    expect(replayTranscript).toContain('event: project_created');
    expect(replayTranscript).toContain('"expectedKnowledge":"How replicated logs remain consistent."');

    const headerController = new AbortController();
    const headerReplay = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=0`,
      { headers: { 'last-event-id': '1' }, signal: headerController.signal },
    );
    const headerTranscript = await waitForSseEvent(headerReplay, headerController, 'project_created');
    expect(headerTranscript).not.toContain('event: project_creation_accepted');

    const resyncController = new AbortController();
    const unknownCursor = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=999`,
      { signal: resyncController.signal },
    );
    const resyncTranscript = await waitForSseEvent(unknownCursor, resyncController, 'resync');
    expect(resyncTranscript).toContain('\"reason\":\"cursor_unknown\"');
    expect(resyncTranscript).not.toContain('id:');

    const outdatedController = new AbortController();
    const outdated = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=0&protocol=2`,
      { signal: outdatedController.signal },
    );
    const outdatedTranscript = await waitForSseEvent(outdated, outdatedController, 'client_outdated');
    expect(outdatedTranscript).toContain('"requiredProtocol":1');

    const snapshot = await client.getProject(receipt.projectId);
    expect(snapshot).toMatchObject({ status: 'ready', asOfSeq: 2, topic, goal });
    expect(snapshot).not.toHaveProperty('roadmap');
    expect(snapshot).not.toHaveProperty('evidence');
    expect(snapshot).not.toHaveProperty('milestones');
    expect(snapshot).not.toHaveProperty('concessions');
    expect(await client.listProjects()).toMatchObject([{ topic }]);
    const recentPage = await client.getProjectEventHistory(receipt.projectId, undefined, 1);
    expect(recentPage.events.map((event) => event.seq)).toEqual([2]);
    expect(recentPage.events[0]).toMatchObject({
      type: 'project_created',
      refs: { projectId: receipt.projectId },
      data: { topic, goal },
    });
    expect(recentPage.events[0]?.recordedAt).toBeTruthy();
    expect(recentPage.nextBefore).toBe(2);
    const olderCursor = recentPage.nextBefore;
    if (olderCursor === null) throw new Error('The event history did not offer a previous page.');
    const olderPage = await client.getProjectEventHistory(receipt.projectId, olderCursor, 1);
    expect(olderPage.events.map((event) => event.seq)).toEqual([1]);
    expect(olderPage.events[0]?.data).toMatchObject({ status: 'ready', asOfSeq: 2, topic, goal });
    expect(olderPage.nextBefore).toBeNull();
    expect([...recentPage.events, ...olderPage.events].map((event) => event.type).sort()).toEqual([
      'project_created',
      'project_creation_accepted',
    ].sort());

    // Losing the delivery index forces resynchronization but does not erase domain history.
    const database = createDatabase(environment.databaseUrl);
    try {
      await database.pool.query('DELETE FROM project_event_deliveries WHERE project_id = $1', [receipt.projectId]);
    } finally {
      await database.pool.end();
    }
    const expiredController = new AbortController();
    const expiredStream = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=1`,
      { signal: expiredController.signal },
    );
    const expiredTranscript = await waitForSseEvent(expiredStream, expiredController, 'resync');
    expect(expiredTranscript).toContain('"reason":"cursor_expired"');
    await expect(client.getProject(receipt.projectId)).resolves.toMatchObject({ status: 'ready', topic, goal });
    expect((await client.getProjectEventHistory(receipt.projectId, undefined, 100)).events.map((event) => event.seq)).toEqual([1, 2]);

    await environment.restart();
    const restartedClient = clientAtCurrentAddress();
    const retried = await restartedClient.createProject(command);
    expect(retried).toEqual(receipt);
    // Neither the retry nor the rejected reuse below leaves the account locked by a connection returned to the pool.
    await expectAccountLockable('first@example.test');
    expect(await restartedClient.listProjects()).toHaveLength(1);
    await expect(restartedClient.getProject(receipt.projectId)).resolves.toMatchObject({ topic, goal });
    await expect(restartedClient.createProject({
      ...command,
      goal: { ...goal, expectedKnowledge: 'Different payload' },
    })).rejects.toMatchObject({
      status: 409,
      code: 'command_id_reused',
      details: { error: 'command_id_reused', message: 'This commandId was already used with a different payload.' },
    } satisfies Partial<MentatApiError>);
    await expect(restartedClient.createProject({ ...command, scorePredictions: true })).rejects.toMatchObject({
      status: 409, code: 'command_id_reused',
    });
    await expectAccountLockable('first@example.test');
  }, 90_000);

  it('replays a fact committed between the snapshot and stream connection', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const client = clientAtCurrentAddress();
    await environment.killWorkers();
    let projectId: string;
    let snapshotSeq: number;
    try {
      const receipt = await client.createProject({
        commandId: newCommandId(),
        topic: 'Snapshot to stream',
        goal: { expectedKnowledge: 'Event replay', expectedCapabilities: 'Recover missed events' },
      });
      projectId = receipt.projectId;
      const snapshot = await client.getProject(projectId);
      snapshotSeq = snapshot.asOfSeq;
      expect(snapshotSeq).toBe(1);
    } finally {
      await environment.startWorker();
    }
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    const controller = new AbortController();
    const stream = await authenticatedFetch(
      `${baseUrl}/api/projects/${projectId}/events?after=${snapshotSeq}`,
      { signal: controller.signal },
    );
    const transcript = await waitForSseEvent(stream, controller, 'project_created');
    expect(transcript).toContain('"topic":"Snapshot to stream"');
  }, 90_000);

  it('creates the project once the account is reactivated, even though pg-boss keeps the job that found it deactivated', async () => {
    const client = clientAtCurrentAddress();
    const command = {
      commandId: newCommandId(),
      topic: 'Riattivazione',
      goal: { expectedKnowledge: 'Che cosa succede a un account riattivato.', expectedCapabilities: 'Riprendere un lavoro sospeso.' },
    };
    const database = createDatabase(environment.databaseUrl);
    try {
      await environment.killWorkers();
      let receipt: AcceptedReceipt;
      try {
        receipt = await client.createProject(command);
        expect(await environment.runCli(['deactivate-account', '--email', 'first@example.test'])).toBe('Account deactivated.');
      } finally {
        await environment.startWorker();
      }
      // The worker took the job, found the account deactivated and left the work to its reactivation; pg-boss keeps that job.
      await expect.poll(async () => (await database.pool.query<{ state: string }>(
        "SELECT state FROM pgboss.job WHERE data->>'workId' = $1", [receipt.workId],
      )).rows.map(({ state }) => state), { timeout: 60_000 }).toEqual(['completed']);
      expect(await environment.runCli(['reactivate-account', '--email', 'first@example.test'])).toBe('Account reactivated.');
      await client.login({ identifier: 'first@example.test', password: 'a-long-test-password' });
      await expect(client.createProject(command)).resolves.toEqual(receipt);
      await expect.poll(async () => (await client.getProject(receipt.projectId)).status, { timeout: 60_000 }).toBe('ready');
      expect(await eventTypes(client, receipt.projectId)).toEqual(['project_creation_accepted', 'project_created']);
      expect(await liveJobCount(database, receipt)).toBe(0);
    } finally {
      await database.pool.end();
    }
  }, 90_000);

  it('completes after a worker restart a creation left running by a crash or whose job ended without running it', async () => {
    const client = clientAtCurrentAddress();
    const interruptedCommand = {
      commandId: newCommandId(),
      topic: 'Creazione interrotta',
      goal: { expectedKnowledge: 'Il recupero dopo un crash.', expectedCapabilities: 'Riprendere la creazione.' },
    };
    const database = createDatabase(environment.databaseUrl);
    try {
      await environment.killWorkers();
      let interrupted: AcceptedReceipt;
      let orphaned: AcceptedReceipt;
      try {
        interrupted = await client.createProject(interruptedCommand);
        orphaned = await client.createProject({
          commandId: newCommandId(),
          topic: 'Lavoro senza job',
          goal: { expectedKnowledge: 'Un lavoro accettato il cui job è finito.', expectedCapabilities: 'Consegnarlo di nuovo.' },
        });
        // As a crash leaves them: a worker took the first and died; the job of the second ended (expired) before running it.
        await database.pool.query("UPDATE work_items SET status = 'running', started_at = accepted_at, attempt_count = 1 WHERE id = $1", [interrupted.workId]);
        await database.pool.query(
          "UPDATE pgboss.job SET state = 'failed', completed_on = now() WHERE data->>'workId' = ANY($1::text[])",
          [[interrupted.workId, orphaned.workId]],
        );
        // A retry with the same commandId gives back the receipt and does not deliver a work that still looks running.
        await expect(client.createProject(interruptedCommand)).resolves.toEqual(interrupted);
        expect(await liveJobCount(database, interrupted)).toBe(0);
      } finally {
        await environment.startWorker();
      }
      for (const receipt of [interrupted, orphaned]) {
        await expect.poll(async () => (await client.getProject(receipt.projectId)).status, { timeout: 60_000 }).toBe('ready');
        expect(await eventTypes(client, receipt.projectId)).toEqual(['project_creation_accepted', 'project_created']);
        expect(await liveJobCount(database, receipt)).toBe(0);
      }
    } finally {
      await database.pool.end();
    }
  }, 90_000);

  it('LEARNQA: a surviving worker completes, with no restart and no new command, the creations of a worker that died', async () => {
    const client = clientAtCurrentAddress();
    const database = createDatabase(environment.databaseUrl);
    // The other worker's database session: its executions live as long as it does.
    const other = await database.pool.connect();
    let otherReleased = false;
    try {
      await environment.killWorkers();
      let interrupted: AcceptedReceipt;
      let expired: AcceptedReceipt;
      try {
        interrupted = await client.createProject({ commandId: newCommandId(), topic: 'Creazione del worker caduto',
          goal: { expectedKnowledge: 'Il recupero mentre un worker resta attivo.', expectedCapabilities: 'Riprendere la creazione.' } });
        expired = await client.createProject({ commandId: newCommandId(), topic: 'Job scaduto del worker caduto',
          goal: { expectedKnowledge: 'Un job finito senza eseguire il lavoro.', expectedCapabilities: 'Consegnarlo di nuovo.' } });
        // The other worker took both jobs; it runs the first creation, and has not started the second yet.
        await database.pool.query("UPDATE pgboss.job SET state = 'active', started_on = now() WHERE data->>'workId' = ANY($1::text[])", [[interrupted.workId, expired.workId]]);
        await database.pool.query("UPDATE work_items SET status = 'running', started_at = accepted_at, attempt_count = 1 WHERE id = $1", [interrupted.workId]);
        await other.query(`INSERT INTO worker_executions (id, job_id, work_id, project_id, account_id, work_type, priority, backend_pid, backend_started_at, slot, claimed_at, started_at)
          SELECT gen_random_uuid(), j.id, w.id, w.project_id, w.account_id, w.work_type, 1, pg_backend_pid(), a.backend_start, 1, now(), now()
          FROM work_items w JOIN pgboss.job j ON j.data->>'workId' = w.id::text JOIN pg_stat_activity a ON a.pid = pg_backend_pid() WHERE w.id = $1`, [interrupted.workId]);
      } finally {
        // This worker starts while the other one is alive: its start leaves the other worker's work alone.
        await environment.startWorker();
      }
      expect((await client.getProject(interrupted.projectId)).status).not.toBe('ready');
      // The other worker dies: its session is gone, and the job of the second creation expires.
      other.release(true);
      otherReleased = true;
      await database.pool.query("UPDATE pgboss.job SET state = 'failed', completed_on = now() WHERE data->>'workId' = $1", [expired.workId]);
      for (const receipt of [interrupted, expired]) {
        await expect.poll(async () => (await client.getProject(receipt.projectId)).status, { timeout: 60_000 }).toBe('ready');
        expect(await eventTypes(client, receipt.projectId)).toEqual(['project_creation_accepted', 'project_created']);
        expect(await liveJobCount(database, receipt)).toBe(0);
      }
    } finally {
      if (!otherReleased) other.release(true);
      await database.pool.end();
    }
  }, 120_000);

  it('does not issue another bootstrap token after the first account exists', async () => {
    await expect(environment.runCli(['bootstrap-token', '--json'])).rejects.toThrow(/Bootstrap is closed/);
  });
});
