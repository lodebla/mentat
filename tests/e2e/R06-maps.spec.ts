import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';

test('map navigation preserves the complete graph on desktop and phone', async ({ page }) => {
  let performanceId = '';
  const provider = createServer((_request, response) => {
    const concepts = [
      { id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] },
      { id: 'b', title: 'Beta', estimatedMinutes: 30, prerequisiteIds: ['a'] },
      { id: 'c', title: 'Gamma', estimatedMinutes: 30, prerequisiteIds: ['a', 'b'] },
    ];
    const proposal = { version: '1', concepts, targets: concepts.flatMap((concept) => [1, 2, 3].map((n) => ({ id: `${concept.id}${n}`, conceptId: concept.id, revision: '1', statement: `${concept.title} ${n}`, requiredLevel: 2 }))), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['c'] }] };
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
    await page.getByLabel('Email').fill('admin-r06-map@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r06-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentialResponse.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-r06-map@example.test', password: 'a-learner-r06-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-r06-map@example.test', password: 'a-learner-r06-password' }) });
      if (!response.ok) throw new Error(`Login failed: ${response.status}`);
    });
    await page.goto('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    await page.getByLabel('Argomento').fill('Mappe');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Prestazioni target per Mappe' });
    await editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true }).click();
    const input = editor.getByLabel('Prestazione 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma prestazioni' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Mappe' });
    await review.getByRole('button', { name: 'Genera roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Gamma' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    const before = await page.evaluate(async () => { const projects = await (await fetch('/api/projects')).json(); const projectId = projects[0].projectId; return { projectId, snapshot: await (await fetch(`/api/projects/${projectId}`)).json() }; });
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    // The reduced map is in the panel beside the conversation; the full map is a section of the head.
    await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Mappa ridotta' })).toBeVisible();
    await page.getByRole('button', { name: 'Mappa', exact: true }).click();
    const map = page.getByRole('region', { name: 'Mappa del percorso' });
    await expect(map.getByTestId('hidden-edge')).toHaveCount(0);
    await map.getByLabel('Mostra archi nascosti').check();
    await expect(map.getByTestId('hidden-edge')).toHaveCount(1);
    // Keyboard order: the switch, the zoom group («−», «Adatta», «+»), the map area, then the nodes.
    await map.getByLabel('Mostra archi nascosti').focus();
    await page.keyboard.press('Tab');
    await expect(map.getByRole('group', { name: 'Zoom della mappa' }).getByRole('button').first()).toBeFocused();
    await map.getByRole('button', { name: 'Ingrandisci la mappa' }).focus();
    await page.keyboard.press('Tab');
    await expect(map.getByLabel('Area navigabile della mappa')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(map.getByRole('button', { name: /^Alfa\./ })).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(map.getByRole('button', { name: /^Gamma\./ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Dettaglio del nodo' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Prerequisiti effettivi' })).toBeVisible();
    await expect(page.locator('.roadmap-screen').getByText('Alfa', { exact: true })).toBeVisible();
    await expect(page.locator('.roadmap-screen').getByText('Beta', { exact: true })).toBeVisible();
    const after = await page.evaluate(async (id) => (await fetch(`/api/projects/${id}`)).json(), before.projectId);
    expect(after).toEqual(before.snapshot);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Indietro', exact: true }).click();
    await page.getByRole('button', { name: 'Indietro', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Mappa ridotta' })).toBeHidden();
    // On the phone the sections are a list under «Sezioni».
    await page.getByRole('button', { name: 'Sezioni', exact: true }).click();
    await page.getByRole('button', { name: 'Mappa', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Mappa del percorso' })).toBeVisible();
    await page.getByRole('button', { name: 'Indietro', exact: true }).click();
    await page.getByRole('button', { name: 'Sezioni', exact: true }).click();
    await page.getByRole('button', { name: 'Percorso', exact: true }).click();
    await page.getByRole('button', { name: 'Apri mappa' }).click();
    await expect(page.getByRole('heading', { name: 'Legenda' })).toBeVisible();
    await expect(page.getByRole('dialog').getByRole('button', { name: /Approva/ })).toHaveCount(0);
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
