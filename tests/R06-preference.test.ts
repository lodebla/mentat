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

it('persists search exclusion as an idempotent public project fact', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r06@example.test', password: 'a-long-test-password', birthYear: 1990 });
  const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'SQL', expectedCapabilities: 'Query' } });
  while ((await client.getProject(created.projectId)).status !== 'ready') await delay(100);
  const command = { commandId: newCommandId(), excludeFromOtherProjectsSearch: true };
  const first = await client.setSearchExclusion(created.projectId, command);
  expect(await client.setSearchExclusion(created.projectId, command)).toEqual(first);
  const reused = await authenticatedFetch(`${environment.baseUrl}/api/projects/${created.projectId}/commands/set_search_exclusion`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, excludeFromOtherProjectsSearch: false }) });
  expect(reused.status).toBe(409);
  expect(await client.getProject(created.projectId)).toMatchObject({ excludeFromOtherProjectsSearch: true });
  const history = await client.getProjectEventHistory(created.projectId);
  expect(history.events.filter((event) => event.type === 'project_search_exclusion_changed')).toMatchObject([{ data: { excludeFromOtherProjectsSearch: true } }]);
}, 120_000);

it('keeps the preference in the later project-created event', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await environment.killWorkers();
  const created = await client.createProject({ commandId: newCommandId(), topic: 'Altro', goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } });
  await client.setSearchExclusion(created.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
  await environment.startWorker();
  while ((await client.getProject(created.projectId)).status !== 'ready') await delay(100);
  const history = await client.getProjectEventHistory(created.projectId);
  expect(history.events.filter((event) => event.type === 'project_created')).toMatchObject([{ data: { excludeFromOtherProjectsSearch: true } }]);
}, 120_000);

it('does not let another account change or read the preference of a project', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const created = await client.createProject({ commandId: newCommandId(), topic: 'Privato', goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } });
  while ((await client.getProject(created.projectId)).status !== 'ready') await delay(100);
  const ownerCookie = cookie;
  await client.createAccount({ email: 'r06-other@example.test', password: 'another-long-password', birthYear: 1990 });
  cookie = '';
  await client.login({ identifier: 'r06-other@example.test', password: 'another-long-password' });
  await expect(client.setSearchExclusion(created.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true })).rejects.toMatchObject({ status: 404 });
  await expect(client.getProject(created.projectId)).rejects.toMatchObject({ status: 404 });
  await expect(client.getProjectEventHistory(created.projectId)).rejects.toMatchObject({ status: 404 });
  cookie = ownerCookie;
  expect(await client.getProject(created.projectId)).toMatchObject({ excludeFromOtherProjectsSearch: false });
  const history = await client.getProjectEventHistory(created.projectId);
  expect(history.events.filter((event) => event.type === 'project_search_exclusion_changed')).toEqual([]);
}, 120_000);
