import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';

let performanceId = '';
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const isPatch = body.includes('propose_roadmap_patch');
      const concepts = [{ id: 'join', title: 'Join SQL', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'old', title: 'Vecchio nodo', estimatedMinutes: 30, prerequisiteIds: [] }];
      const proposal = { version: '1', concepts, targets: concepts.flatMap((node) => [1, 2, 3].map((n) => ({ id: `${node.id}-${n}`, conceptId: node.id, revision: '1', statement: `${node.title} ${n}`, requiredLevel: 2 }))), performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['join', 'old'] }] };
      const patch = body.includes('crea un ciclo') ? { operations: [{ type: 'add_prerequisite', conceptId: 'join', prerequisiteId: 'join' }] } : { operations: [{ type: 'add_concept', concept: { id: 'subquery', title: 'Sottoquery', estimatedMinutes: 19, prerequisiteIds: [] }, targets: [1, 2, 3].map((n) => ({ id: `s${n}`, revision: '1', statement: `Sottoquery ${n}`, requiredLevel: 2 })) }, { type: 'add_prerequisite', conceptId: 'join', prerequisiteId: 'subquery' }, { type: 'remove_concept', conceptId: 'old' }] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'proposal', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: isPatch ? 'propose_roadmap_patch' : 'propose_roadmap', arguments: JSON.stringify(isPatch ? patch : proposal) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"proposal","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
test.beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
});
test.afterAll(async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  provider.close(() => resolve());
  await promise;
});

test('requests, previews and revises a roadmap patch', async ({ page }) => {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
    if (!code) throw new Error('Bootstrap token unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('admin-r08@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r08-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const setup = await page.evaluate(async (endpoint) => {
      const credentialResponse = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const credential = await credentialResponse.json() as { credentialId: string };
      const model = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credential.credentialId, apiKeyCredentialId: null, parameters: {} }) });
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-r08@example.test', password: 'a-learner-r08-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => { await fetch('/api/auth/logout', { method: 'POST' }); await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-r08@example.test', password: 'a-learner-r08-password' }) }); });
    await page.goto('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await page.getByLabel('Argomento').fill('SQL');
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Capire le join');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Scrivere query');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per SQL' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Scrivere query');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per SQL' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Join SQL' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    // The request of a change lives in the panel beside the conversation.
    await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
    await page.getByLabel('Modifica della roadmap', { exact: true }).fill('Aggiungi sottoquery');
    await page.getByRole('button', { name: 'Richiedi modifica' }).click();
    const card = page.getByRole('region', { name: 'Modifica della roadmap', exact: true });
    await expect(card.getByText('Sottoquery', { exact: false }).first()).toBeVisible();
    await expect(card.getByText('senza evidenze ereditate', { exact: false })).toBeVisible();
    await expect(card.getByText('Archivia il nodo Vecchio nodo.', { exact: true })).toBeVisible();
    await expect(card.getByText('Avviso:', { exact: false })).toBeVisible();
    // R10: the main card now offers the single «Conferma»; the map never does.
    await expect(card.getByRole('button', { name: 'Conferma', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Mappa', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Mappa della roadmap' }).getByText('Sottoquery', { exact: false }).first()).toBeVisible();
    await expect(page.getByRole('region', { name: 'Mappa della roadmap' }).getByRole('button', { name: 'Conferma', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Mappa della roadmap' }).getByRole('button', { name: /Join SQL.*nodo modificato/ })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Mappa della roadmap' }).getByRole('button', { name: /Vecchio nodo.*nodo archiviato/ })).toBeVisible();
    await page.goBack();
    await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
    await page.route('**/commands/confirm_roadmap_patch', (route) => route.abort('internetdisconnected'), { times: 1 });
    await card.getByRole('button', { name: 'Conferma', exact: true }).click();
    const retry = card.getByRole('button', { name: 'Riprova la conferma' });
    await expect(retry).toBeEnabled();
    await card.getByLabel('Chiedi una modifica').fill('Mostra più esempi e crea un ciclo');
    await card.getByLabel('Chiedi una modifica').focus();
    await page.keyboard.press('Tab');
    await expect(card.getByRole('button', { name: 'Richiedi modifica' })).toBeFocused();
    await card.getByRole('button', { name: 'Richiedi modifica' }).click();
    await expect(card.getByText('(proposta 2)', { exact: false })).toBeVisible();
    await expect(card.getByText('Impedimento:', { exact: false })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Conferma', exact: true })).toHaveCount(0);
    // The reload opens the study again: the conversation says a proposal waits, and opens it; from the project page the pending change
    // is one click away too.
    await page.reload();
    await page.getByRole('region', { name: 'Modifica della roadmap in attesa' }).getByRole('button', { name: 'Apri la proposta' }).click();
    await expect(page.getByRole('region', { name: 'Modifica della roadmap', exact: true }).getByText('(proposta 2)', { exact: false })).toBeVisible();
    await expect(retry).toHaveCount(0);
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await page.getByRole('button', { name: /Modifica della roadmap in attesa — apri la proposta 2/ }).click();
    await expect(page.getByRole('region', { name: 'Modifica della roadmap', exact: true }).getByText('(proposta 2)', { exact: false })).toBeVisible();
});
