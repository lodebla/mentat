import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';

test('voluntary access explains the reservation in text and map views', async ({ page }) => {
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
    await page.getByLabel('Email').fill('admin-r07-access@example.test');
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
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-r07-access@example.test', password: 'a-learner-r06-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-r07-access@example.test', password: 'a-learner-r06-password' }) });
      if (!response.ok) throw new Error(`Login failed: ${response.status}`);
    });
    await page.goto('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    await page.getByLabel('Argomento').fill('Mappe');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Mappe' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Mappe' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Gamma' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Beta: più avanti' }).click();
    const detail = page.getByRole('dialog', { name: 'Vista della roadmap' });
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByText('Obiettivi affrontati: 0 su 3. Appresi: 0. Prima esplorazione: affrontali tutti e superane almeno 2.', { exact: false })).toBeVisible();
    const proceed = page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Prosegui comunque' });
    await expect(proceed).toHaveAccessibleDescription(/con riserva.*Alfa/);
    await proceed.click();
    // R13: the change opens the study view of the node at once.
    await expect(detail.getByTestId('study-active-node')).toHaveText('Nodo attivo: Beta');
    await detail.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Beta: con riserva' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Gamma: più avanti' })).toBeVisible();
    await page.getByRole('button', { name: 'Beta: con riserva' }).click();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByText(/Disponibilità: con riserva/)).toBeVisible();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByText(/Accesso con riserva\. Alfa: hai scelto di proseguire/)).toBeVisible();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' })).toBeVisible();
    const map = page.getByRole('region', { name: 'Mappa della roadmap' });
    await expect(map.getByRole('button', { name: /Beta.*Disponibilità: con riserva/ })).toBeVisible();
    await map.getByRole('button', { name: /^Alfa\./ }).click();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByText(/Disponibilità: disponibile/)).toBeVisible();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    // ONECHAT: the chat in course moves to Alfa: the same chat, now across two nodes, no other one made.
    await expect.poll(async () => page.evaluate(async () => {
      const projects = await (await fetch('/api/projects')).json();
      const snapshot = await (await fetch(`/api/projects/${projects[0].projectId}`)).json();
      const studyChats = snapshot.focus.sessions.filter((session: { kind: string }) => session.kind === 'study');
      return { version: snapshot.focus.activationVersion, chats: studyChats.length, kept: studyChats[0]?.sessionId === snapshot.focus.activeSessionId, nodes: studyChats[0]?.nodes };
    })).toEqual({ version: 2, chats: 1, kept: true, nodes: ['b', 'a'] });
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
