import { expect, test } from './support/audited-test';
import { newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

// HTTP/1.1 (Next without a proxy, `docker compose up`) gives a page six connections per origin: one stream per project
// used them all with six projects and every other request of the page waited forever.
const projectCount = 7;
let environment: TestEnvironment;
let code: string;
let baseUrl: string;
test.beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  if (!environment.baseUrl) throw new Error('The web server did not start.');
  baseUrl = environment.baseUrl;
  code = await createBootstrapCode(environment);
});
test.afterAll(async () => {
  await environment?.close();
});

test('a dashboard with seven projects keeps one stream and its other requests answer', async ({ page }) => {
  await page.goto(`${baseUrl}/bootstrap`);
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('many-projects@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-many-projects-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL(`${baseUrl}/`);
  await page.getByTestId('telemetry-choice-submit').click();
  const projectIds: string[] = [];
  for (let index = 1; index <= projectCount; index += 1) {
    const created = await page.request.post(`${baseUrl}/api/projects`, {
      headers: { origin: baseUrl },
      data: { commandId: newCommandId(), topic: `Progetto parallelo ${index}`, goal: { expectedKnowledge: 'Sapere', expectedCapabilities: 'Fare' } },
    });
    expect(created.status()).toBe(202);
    projectIds.push((await created.json() as { projectId: string }).projectId);
  }

  // The invariant is at most ONE open SSE connection per tab: the dashboard reopens its stream when the list of projects it follows
  // grows (the first opening follows one project, the next all seven) and closes the previous one first, so the open ones are counted.
  const streamPaths = new Set<string>();
  const openStreams = new Set<object>();
  let mostOpenStreams = 0;
  page.on('request', (request) => {
    if (!request.headers().accept?.includes('text/event-stream')) return;
    streamPaths.add(new URL(request.url()).pathname);
    openStreams.add(request);
    mostOpenStreams = Math.max(mostOpenStreams, openStreams.size);
  });
  page.on('requestfailed', (request) => openStreams.delete(request));
  page.on('requestfinished', (request) => openStreams.delete(request));
  await page.reload();
  for (let index = 1; index <= projectCount; index += 1) {
    await expect(page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: `Progetto parallelo ${index}`, exact: true })).toHaveCount(1);
  }
  // Every other request of the page still gets its answer while the streams are open.
  const statuses = await page.evaluate(async () => Promise.all([
    fetch('/api/projects').then((response) => response.status),
    fetch('/api/review-plan').then((response) => response.status),
    fetch('/api/projects').then((response) => response.status),
  ]));
  expect(statuses).toEqual([200, 200, 200]);
  expect([...streamPaths]).toEqual(['/api/events']);
  expect(mostOpenStreams).toBe(1);
  expect(openStreams.size).toBe(1);

  // The single stream still carries the facts of the last project.
  const last = page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: `Progetto parallelo ${projectCount}`, exact: true });
  const archive = await page.request.post(`${baseUrl}/api/projects/${projectIds[projectCount - 1]}/commands/archive`, {
    headers: { origin: baseUrl },
    data: { commandId: newCommandId() },
  });
  expect(archive.status()).toBe(200);
  await expect(last).toHaveCount(0);
});
