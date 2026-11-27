// FINAL (revisione, voce Spec 12): il flusso SSE delle cancellazioni telemetriche ricontrolla la sessione a ogni giro, come il flusso dei
// progetti: una sessione revocata (logout altrove, cambio password, account disattivato) non continua a ricevere gli eventi.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;
let cookie = '';

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  database = createDatabase(environment.databaseUrl);
  const client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const response = await fetch(input, init);
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'telemetry-stream@example.test', password: 'a-long-telemetry-stream-password', birthYear: 1990 });
}, 120_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
}, 60_000);

it('ends the telemetry deletion stream once its session is revoked', async () => {
  const controller = new AbortController();
  try {
    const response = await fetch(`${environment.baseUrl}/api/telemetry/sent/events`, { headers: { accept: 'text/event-stream', cookie }, signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    // The instance has one account: revoke its sessions without depending on how the email is stored.
    expect((await database.pool.query('UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL')).rowCount).toBeGreaterThan(0);
    // The poll runs every second: the stream ends well before its first ping (15 s), which a stream that never checks would keep sending.
    let ended = false;
    while (!ended) ({ done: ended } = await reader.read());
    expect(ended).toBe(true);
  } finally {
    controller.abort();
  }
}, 12_000);
