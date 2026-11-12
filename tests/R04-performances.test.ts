import { afterAll, beforeAll, expect, it } from 'vitest';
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
  const command = { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: crypto.randomUUID(), statement: 'Scrivere una query' }] };
  const send = () => authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/confirm_performances`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command) });
  const response = await send();
  expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(await (await send()).json()).toEqual(receipt);
  const snapshot = await client.getProject(project.projectId);
  expect(snapshot).toMatchObject({ performances: { version: 1, confirmed: command.performances } });
}, 90_000);
