// FIXV02 (reviews/V02.md, finding 1): the historical memory read refuses a sequence the project has not recorded yet instead of labelling
// the current memory with a future bound, keeps 0 as the initial bound, and answers the same sequence once a fact has recorded it.
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 40_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

describe('FIXV02: the historical memory read of a sequence the project has not recorded', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixv02@example.test', password: 'a-long-fixv02-password', birthYear: 1990 });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
  }, 60_000);

  const lastSeq = async (projectId: string) => Math.max(0, ...(await client.getProjectEventHistory(projectId, undefined, 100)).events.map((event) => event.seq));
  const read = (projectId: string, atSeq: number) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/memory?atSeq=${atSeq}`);

  it('refuses a future sequence, keeps 0 as the initial bound, and answers the sequence once a fact records it', async () => {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Memoria futura', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    const last = await lastSeq(projectId);

    const future = await read(projectId, last + 1);
    expect(future.status).toBe(400);
    expect(await future.json()).toMatchObject({ error: 'invalid_request' });
    const farFuture = await read(projectId, last + 100);
    expect(farFuture.status).toBe(400);
    expect((await read(projectId, last)).status).toBe(200);
    expect((await read(projectId, 0)).status).toBe(200);

    // A new fact records the next sequence: the read that was refused now answers with that bound.
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: crypto.randomUUID(), statement: 'Scrivere query' }] });
    await eventually(() => lastSeq(projectId), (seq) => seq > last, 'No new fact was recorded.');
    const recorded = await read(projectId, last + 1);
    expect(recorded.status).toBe(200);
    expect(await recorded.json()).toMatchObject({ projectId, atSeq: last + 1 });
  }, 120_000);
});
