import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';

test('reselecting the active node keeps its session even beside an older suspended one', async ({ page }) => {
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
    await page.getByLabel('Email').fill('admin-fixm-reselect@example.test');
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
      const account = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-fixm-reselect@example.test', password: 'a-learner-r06-password', birthYear: 1990, isTest: true }) });
      return [credentialResponse.status, model.status, account.status];
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(setup).toEqual([200, 201, 201]);
    await page.evaluate(async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      const response = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-fixm-reselect@example.test', password: 'a-learner-r06-password' }) });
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
    const version = () => page.evaluate(async () => {
      const projects = await (await fetch('/api/projects')).json();
      const snapshot = await (await fetch(`/api/projects/${projects[0].projectId}`)).json();
      return { version: snapshot.focus.activationVersion as number, active: snapshot.focus.activeSessionId as string | null };
    });
    const detail = page.getByRole('dialog', { name: 'Vista della roadmap' });
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect.poll(async () => (await version()).version).toBe(1);
    const first = await version();
    // R13: the first «Studia questo nodo» opens the study view at once.
    await expect(detail.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
    await detail.getByRole('button', { name: 'Roadmap', exact: true }).click();
    // The focus panel lives in «Sessioni», behind the study view: it is read once the view is closed.
    await openTab(page, 'Sessioni');
    await expect(page.getByTestId(/^active-session-/)).toContainText('Sessione attiva sul nodo «Alfa».');
    await openTab(page, 'Roadmap');
    // Choosing the node already being studied opens its study view without a second activation.
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(detail.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
    expect(await version()).toEqual(first);
    await detail.getByRole('button', { name: 'Roadmap', exact: true }).click();

    // A second chat on the same node, started with «Nuova chat», suspends the first one (ONECHAT).
    await openTab(page, 'Sessioni');
    await page.getByRole('button', { name: 'Nuova chat su «Alfa»' }).click();
    await expect.poll(async () => (await version()).version).toBe(2);
    const second = await version();
    expect(second.active).not.toBe(first.active);
    await expect(page.getByText('Sessione su Alfa in pausa: la ritrovi in «Sessioni».')).toBeVisible();
    // «Nuova chat» opened the study view of the new chat (R13).
    await detail.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await openTab(page, 'Roadmap');
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(detail.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
    expect(await version()).toEqual(second);
  } finally {
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
