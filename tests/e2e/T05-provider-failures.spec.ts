import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';

test('keeps a dimmed interrupted answer, retries below it, then offers an idempotent retry', async ({ page }) => {
  let performanceId = '';
  let tutorCalls = 0;
  const breakStream = Promise.withResolvers<void>();
  const finishRetry = Promise.withResolvers<void>();
  const roadmapSent = Promise.withResolvers<void>();
  const tutorSent = Promise.withResolvers<void>();
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const tutor = body.includes('"name":"ask"');
      const call = tutor ? ++tutorCalls : 0;
      if (call === 3) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Invalid credentials' } }));
        return;
      }
      if (call === 2) {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Provider temporarily unavailable' } }));
        return;
      }
      const name = tutor ? 'ask' : 'propose_roadmap';
      const args = JSON.stringify(tutor
        ? { conceptId: 'a', intent: 'Ragionare', presentation: { message: call === 1 ? 'Una risposta parziale e leggibile.' : 'Quale replica leggeresti adesso?' }, response: { kind: 'free_text' } }
        : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] });
      const split = tutor ? args.indexOf(call === 1 ? 'parziale' : 'replica') + (call === 1 ? 'parziale' : 'replica').length : args.length;
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: args.slice(0, split) } }] }));
      if (call === 1) tutorSent.resolve();
      void (tutor ? (call === 1 ? breakStream.promise : finishRetry.promise) : Promise.resolve()).then(() => {
        if (call === 1) { response.destroy(); return; }
        if (tutor) response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] }));
        response.write(chunk({}, 'tool_calls'));
        response.end('data: [DONE]\n\n');
        if (!tutor) roadmapSent.resolve();
      });
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('t05-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t05-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    expect(await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses = [];
      for (const role of ['roadmap_generator', 'tutor']) statuses.push((await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) })).status);
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      const tutor = disclosures.find((item) => item.role === 'tutor')!;
      statuses.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'tutor', disclosureId: tutor.disclosureId }) })).status);
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`)).toEqual([201, 201, 200]);
    await page.getByLabel('Argomento').fill('Guasti');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Guasti' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Guasti' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await roadmapSent.promise;
    await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
    // R13: «Studia questo nodo» opens the study view, which starts the Tutor.
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(dialog.getByTestId('study-active-node')).toHaveText('Nodo attivo: Alfa');
    await expect(dialog.getByText(/Sessione/)).toHaveCount(0);
    await tutorSent.promise;
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByText('Una risposta parziale', { exact: false })).toBeVisible();
    breakStream.resolve();
    await expect(chat.getByText('Il Tutor non è riuscito a rispondere', { exact: false })).toBeVisible();
    const interrupted = chat.locator('div').filter({ has: page.getByText('risposta interrotta', { exact: true }) }).last();
    await expect(interrupted).toHaveCSS('opacity', '0.65');
    await expect(interrupted.getByText('Una risposta parziale', { exact: false })).toBeVisible();
    const retry = chat.getByRole('button', { name: 'Riprova', exact: true });
    const commands: string[] = [];
    await page.route('**/commands/retry_tutor', async (route) => {
      commands.push((route.request().postDataJSON() as { commandId: string }).commandId);
      if (commands.length === 1) return route.abort('failed');
      if (commands.length === 2) {
        // The server started the retry, but its receipt never reached the browser.
        const receipt = await route.fetch();
        expect(receipt.status()).toBe(202);
        return route.abort('failed');
      }
      return route.continue();
    });
    await retry.click();
    const unconfirmed = chat.getByText('Non ho ricevuto conferma', { exact: false });
    await expect(unconfirmed).toBeVisible();
    await retry.click();
    await expect(chat.getByText('Il tuo account non risponde più', { exact: false })).toBeVisible();
    await expect(unconfirmed).toHaveCount(0);
    expect(commands[1]).toBe(commands[0]);
    await retry.click();
    await expect(chat.getByText('Quale replica', { exact: false })).toBeVisible();
    await expect(interrupted).toBeVisible();
    expect(commands[2]).not.toBe(commands[1]);
    finishRetry.resolve();
    await expect(chat.getByText('Quale replica leggeresti adesso?', { exact: true })).toHaveCount(1);
    await expect(chat.getByText('risposta interrotta', { exact: true })).toHaveCount(1);
    await expect(chat.getByRole('button', { name: 'Riprova', exact: true })).toHaveCount(0);
    expect(tutorCalls).toBe(4);
    await reloadConversation(page);
    await expect(chat.getByText('risposta interrotta', { exact: true })).toHaveCount(1);
    await expect(chat.getByText('Quale replica leggeresti adesso?', { exact: true })).toHaveCount(1);
    expect(tutorCalls).toBe(4);
  } finally {
    breakStream.resolve();
    finishRetry.resolve();
    const closed = once(provider, 'close');
    provider.close();
    await closed;
  }
});
