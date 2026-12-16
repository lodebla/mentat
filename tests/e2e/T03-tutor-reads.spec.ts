import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';

test('node reads remain visible and a failed turn can be retried', async ({ page }) => {
  let performanceId = '';
  let tutorCalls = 0;
  let failuresRemaining = 0;
  const tutorRequests: string[] = [];
  const release = Promise.withResolvers<void>();
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const isTutor = body.includes('"name":"ask"');
      if (isTutor) tutorRequests.push(body);
      const reading = isTutor && tutorCalls++ === 0;
      const name = isTutor ? reading ? 'read_node' : 'ask' : 'propose_roadmap';
      const invalid = isTutor && failuresRemaining > 0;
      if (invalid) failuresRemaining--;
      const args = invalid ? { conceptId: 'a' } : reading ? { conceptId: 'a' } : isTutor
        ? { conceptId: 'a', intent: 'Ragionare', presentation: { message: 'Che cosa proveresti per primo?' }, response: { kind: 'choice', options: ['Prima opzione', 'Seconda opzione'] } }
        : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] };
      const send = () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40,"completion_tokens":9,"total_tokens":49}}\n\n');
        response.end('data: [DONE]\n\n');
      };
      if (isTutor && !reading) void release.promise.then(send);
      else send();
    });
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
    await page.getByLabel('Email').fill('tutor-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-tutor-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const statuses = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses = [];
      for (const role of ['roadmap_generator', 'tutor']) {
        const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
        statuses.push(result.status);
      }
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      const tutor = disclosures.find((item) => item.role === 'tutor');
      if (!tutor) throw new Error('Tutor disclosure missing');
      statuses.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'tutor', disclosureId: tutor.disclosureId }) })).status);
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(statuses).toEqual([201, 201, 200]);
    await page.getByLabel('Argomento').fill('Tutor');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Tutor' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Tutor' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
    // R13: «Studia questo nodo» opens the study view, which starts the Tutor.
    const starting = page.waitForResponse((response) => response.url().endsWith('/commands/start_tutor'));
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(dialog.getByTestId('study-active-node')).toHaveText('Nodo attivo: Alfa');
    await expect(dialog.getByText(/Sessione/)).toHaveCount(0);
    const started = await starting;
    expect(await started.json()).toMatchObject({ status: 'accepted' });
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByText('Sto leggendo il nodo a…')).toBeVisible();
    expect(tutorRequests[0]).toContain('Conoscere');
    expect(tutorRequests[0]).toContain('Alfa 1');
    expect(tutorRequests[0]).toContain('requiredLevel');
    expect(tutorRequests[0]).toContain('Risultato');
    release.resolve();
    await expect(chat.getByText('Che cosa proveresti per primo?')).toBeVisible();
    for (const field of ['progress', 'availability', 'mastery', 'memory', 'recentEvidence', 'recentErrors']) {
      expect(tutorRequests[1]).toContain(field);
    }
    await expect(chat.getByText('Sto leggendo il nodo a…')).toHaveCount(0);
    const summary = chat.locator('summary', { hasText: /^Ha letto 1 fonte ▸$/ });
    await expect(summary).toBeVisible();
    await expect(chat.getByText('Nodo a', { exact: true })).toBeHidden();
    await summary.click();
    await expect(chat.getByText('Nodo a', { exact: true })).toBeVisible();
    await summary.click();
    await expect(chat.getByText('Nodo a', { exact: true })).toBeHidden();
    failuresRemaining = 3;
    await chat.getByLabel('Messaggio al Tutor').fill('Un altro esempio');
    await chat.getByRole('button', { name: 'Invia' }).click();
    await expect(chat.getByText('Il Tutor non è riuscito a rispondere.')).toBeVisible();
    await chat.getByRole('button', { name: 'Riprova', exact: true }).click();
    await expect(chat.getByText('Che cosa proveresti per primo?')).toHaveCount(2);
    await expect(chat.getByText('Un altro esempio')).toHaveCount(1);
    await reloadConversation(page);
    await expect(page.getByText('Ha letto 1 fonte')).toBeVisible();
  } finally {
    release.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    provider.close(() => resolve());
    await promise;
  }
});
