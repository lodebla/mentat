import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { openTab } from '../../packages/testing/src/browser';

test('a test learner reviews and explicitly approves a roadmap, then reconnects', async ({ page }) => {
  let performanceId = '';
  const provider = createServer((_request, response) => {
    const proposal = {
      version: '1',
      concepts: [{ id: 'join', title: 'Join SQL', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [
        { id: 'a', conceptId: 'join', revision: '1', statement: 'Spiegare join', requiredLevel: 2 },
        { id: 'b', conceptId: 'join', revision: '1', statement: 'Scrivere join', requiredLevel: 3 },
        { id: 'c', conceptId: 'join', revision: '1', statement: 'Scegliere join', requiredLevel: 3 },
      ],
      performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['join'] }],
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'proposal', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_roadmap', arguments: JSON.stringify(proposal) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"proposal","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
    if (!code) throw new Error('Bootstrap token unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('admin-r05@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r05-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentialResponse.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-r05@example.test', password: 'a-learner-r05-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-r05@example.test', password: 'a-learner-r05-password' }) });
      if (!response.ok) throw new Error(`Login failed: ${response.status}`);
    });
    await page.goto('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    await page.getByLabel('Argomento').fill('SQL');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Capire le join');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Scrivere query');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Prestazioni target per SQL' });
    await expect(editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true })).toBeVisible();
    await editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true }).click();
    const input = editor.getByLabel('Prestazione 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Scrivere query');
    await editor.getByRole('button', { name: 'Conferma prestazioni' }).click();
    await expect(page.getByText('Prestazioni confermate.')).toBeVisible();
    const review = page.getByRole('region', { name: 'Roadmap per SQL' });
    await review.getByRole('button', { name: 'Genera roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Join SQL' })).toBeVisible();
    await expect(review.getByText('Durata totale: 30 minuti', { exact: false })).toBeVisible();
    await expect(review.getByText('Spiegare join — livello minimo L2')).toBeVisible();
    await expect(review.getByText('Scrivere join — livello minimo L3')).toBeVisible();
    await page.route('**/commands/approve_roadmap', (route) => route.abort());
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Failed to fetch')).toBeVisible();
    await page.unroute('**/commands/approve_roadmap');
    await page.reload();
    await review.getByLabel('Chiedi una modifica').fill('Aggiungi esempi');
    const requested = page.waitForRequest((request) => request.method() === 'POST' && /\/commands\/(approve_roadmap|generate_roadmap)$/.test(request.url()));
    await review.getByRole('button', { name: 'Richiedi modifica' }).click();
    expect((await requested).url()).toContain('/commands/generate_roadmap');
    await expect(review.getByRole('button', { name: 'Approva roadmap' })).toBeEnabled();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await openTab(page, 'Obiettivi');
    await expect(editor.getByRole('button', { name: 'Conferma prestazioni' })).toBeDisabled();
    await openTab(page, 'Percorso');
    await page.reload();
    await expect(page.getByRole('region', { name: 'Roadmap per SQL' }).getByText('Roadmap approvata', { exact: false })).toBeVisible();
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
