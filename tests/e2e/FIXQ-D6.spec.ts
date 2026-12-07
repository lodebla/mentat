import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { openTab } from '../../packages/testing/src/browser';

test('an exhausted roadmap generation explains the failure and recovery', async ({ page }) => {
  const provider = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'invalid', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_roadmap', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"invalid","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    const token = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
    if (!token) throw new Error('Bootstrap token unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(token);
    await page.getByLabel('Email').fill('fixq-d6@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentials = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentials.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      return [credentials.status, model.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201]);
    await page.getByLabel('Argomento').fill('SQL');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Capire le join');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Scrivere query');
    const created = page.waitForResponse((response) => response.url().endsWith('/api/projects') && response.request().method() === 'POST');
    await page.getByTestId('create-project').click();
    const { projectId } = await (await created).json() as { projectId: string };
    const editor = page.getByRole('region', { name: 'Prestazioni target per SQL' });
    await expect(editor.getByRole('button', { name: 'Chiedi prestazioni al Tutor' })).toBeEnabled();
    await editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true }).click();
    await editor.getByLabel('Prestazione 1').fill('Scrivere query');
    await editor.getByRole('button', { name: 'Conferma prestazioni' }).click();
    await expect(page.getByText('Prestazioni confermate.')).toBeVisible();
    const roadmap = page.getByRole('region', { name: 'Roadmap per SQL' });
    await roadmap.getByRole('button', { name: 'Genera roadmap' }).click();
    const alert = roadmap.getByRole('alert');
    await expect(alert).toContainText('tentativi');
    await expect(alert).toContainText('Riprova');
    await expect(alert).not.toContainText('limit_reached');
    await page.reload();
    await expect(alert).toContainText('tentativi');
    const unknown = { error: 'unknown_internal_code', message: 'unknown_internal_code' };
    await page.route('**/commands/propose_performances', (route) => route.fulfill({ status: 500, json: unknown }));
    // The confirmed step is closed: its editor opens again to ask for proposals.
    await editor.getByRole('button', { name: 'Modifica prestazioni' }).click();
    await editor.getByRole('button', { name: 'Chiedi prestazioni al Tutor' }).click();
    await expect(editor.getByText('Si è verificato un errore. Riprova o contatta l’amministratore.')).toBeVisible();
    await page.route('**/commands/import_repository', (route) => route.fulfill({ status: 500, json: unknown }));
    await openTab(page, 'Repository');
    const repository = page.getByRole('region', { name: 'Repository Git per SQL' });
    await repository.getByLabel('URL HTTPS del repository').fill('https://example.test/repo.git');
    await repository.getByRole('button', { name: 'Importa repository' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Si è verificato un errore.' })).toBeVisible();
    await page.route(`**/api/projects/${projectId}`, async (route) => {
      const response = await route.fetch();
      const snapshot = await response.json() as { roadmap: { failure: string } };
      snapshot.roadmap.failure = 'unknown_internal_code';
      await route.fulfill({ response, json: snapshot });
    });
    await page.reload();
    await openTab(page, 'Percorso');
    await expect(alert).toHaveText('Si è verificato un errore. Riprova o contatta l’amministratore.');
    await expect(page.getByText('unknown_internal_code')).toHaveCount(0);
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
