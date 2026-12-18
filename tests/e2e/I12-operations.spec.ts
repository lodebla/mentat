import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

test('the tester reads waits, jobs and a failed roadmap as a technical problem in words, and nothing once the view is off', async ({ page }) => {
  // Every roadmap invocation fails: both cycles (an initial invocation and three corrections each) end the generation in error.
  const provider = createServer((request, response) => {
    request.resume();
    request.on('end', () => response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'roadmap failed' } })));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('i12-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-i12-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const configured = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'roadmap', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
      return result.status;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(configured).toBe(201);
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    const performanceId = crypto.randomUUID();
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Roadmap guasta nel browser', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });

    // The tester view on: the server state first, then the page.
    const self = (await client.listAccounts()).find((account) => account.email === 'i12-browser@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    await expect.poll(async () => (await client.getTesterOperations(projectId)).technicalProblems.map(({ kind }) => kind), { timeout: 60_000 })
      .toEqual(expect.arrayContaining(['roadmap_restart', 'roadmap_error']));
    const view = await client.getTesterOperations(projectId);
    const roadmapJob = view.jobs.find((job) => job.type === 'roadmap_generation')!;
    expect(roadmapJob).toMatchObject({ attempt: 8, outcome: 'failed', interruptionReason: 'limit_reached' });

    await page.reload();
    const panel = page.getByTestId(`tester-operations-${projectId}`);
    await expect(panel).toBeVisible();
    // Nothing is read until the tester asks for it.
    await expect(panel.getByTestId('operations-sample-roadmap_generation')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Mostra la diagnostica operativa' }).click();
    await expect(panel.getByTestId('operations-latency-roadmap_generation')).toContainText('Generazione della roadmap');
    await expect(panel.getByTestId('operations-sample-roadmap_generation')).toHaveText('1');
    await expect(panel.getByTestId('operations-latency-tutor_first_token')).toContainText('nessuna osservazione');
    await expect(panel.getByText(/^Ritmo del Tutor/)).toContainText('nessuna osservazione');
    await expect(panel.getByTestId('operations-problem-roadmap_error')).toContainText('problema tecnico, non un voto');
    await expect(panel.getByTestId('operations-problem-roadmap_restart')).toContainText('Ripartenza della roadmap');
    await expect(panel.getByTestId(`operations-job-${roadmapJob.workId}`)).toContainText('limit_reached');
    await expect(panel.getByRole('button', { name: 'Aggiorna la diagnostica operativa' })).toBeVisible();

    // View off: the panel leaves the page and the API refuses.
    await page.getByTestId('tester-view-toggle').click();
    await expect(panel).toHaveCount(0);
    expect((await fetch(`${new URL(page.url()).origin}/api/projects/${projectId}/tester/operations`, { headers: { cookie } })).status).toBe(403);
  } finally {
    provider.closeAllConnections();
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});
