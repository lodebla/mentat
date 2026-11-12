import { afterAll, beforeAll, expect, it } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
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

beforeAll(async () => { environment = await createTestEnvironment({ startWeb: true, startWorker: true }); }, 90_000);
afterAll(async () => { await environment?.close(); }, 30_000);

it('persists a learner selection independently of the proposal size and replays the command', async () => {
  const baseUrl = environment.baseUrl!;
  const client = new MentatClient({ baseUrl, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'performances@example.test', password: 'a-long-test-password', birthYear: 1990 });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Joins', expectedCapabilities: 'Query data' } });
  // Project creation runs in a separate worker.
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  const command = { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: crypto.randomUUID(), statement: 'Scrivere una query' }] };
  const send = () => authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/confirm_performances`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command) });
  const response = await send();
  expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(await (await send()).json()).toEqual(receipt);
  const snapshot = await client.getProject(project.projectId);
  expect(snapshot).toMatchObject({ performances: { version: 1, confirmed: command.performances } });
  const stale = await authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/confirm_performances`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, commandId: newCommandId() }) });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: 'stale', currentVersion: 1 });
  const changed = Array.from({ length: 6 }, (_, index) => ({ id: crypto.randomUUID(), statement: `Obiettivo ${index + 1}` }));
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 1, performances: changed });
  expect(await client.getProject(project.projectId)).toMatchObject({ performances: { version: 2, confirmed: changed } });
  const facts = await client.getProjectEventHistory(project.projectId, undefined, 100);
  expect(facts.events.filter(({ type }) => type === 'performances_confirmed')).toHaveLength(2);
  const candidates = ['Analizzare una query', 'Ottimizzare una query'].map((statement) => ({
    commandId: newCommandId(), expectedVersion: 2, performances: [{ id: crypto.randomUUID(), statement }],
  }));
  const outcomes = await Promise.all(candidates.map((candidate) => client.confirmPerformances(project.projectId, candidate).then(
    (value) => ({ value, error: null }),
    (error: unknown) => ({ value: null, error }),
  )));
  expect(outcomes.filter(({ value }) => value !== null)).toHaveLength(1);
  expect(outcomes.filter(({ error }) => error !== null)[0]?.error).toMatchObject({ code: 'stale', status: 409 });
  const winner = outcomes.findIndex(({ value }) => value !== null);
  expect(await client.getProject(project.projectId)).toMatchObject({ performances: { version: 3, confirmed: candidates[winner]?.performances } });
}, 90_000);
