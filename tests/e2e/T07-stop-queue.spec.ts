import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';

test('stops from the keyboard, preserves read text and queues shortcuts even while a send is pending', async ({ page, context }) => {
  let performanceId = '';
  let tutorCalls = 0;
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const tutor = body.includes('"name":"ask"');
      const index = tutor ? tutorCalls++ : -1;
      const name = tutor ? 'ask' : 'propose_roadmap';
      const args = JSON.stringify(tutor
        ? { conceptId: 'a', intent: 'Ragionare', presentation: { message: index === 0 ? 'Questo testo resta anche dopo lo stop.' : index === 1 ? 'Come risponderesti alla domanda?' : 'La domanda successiva aspetta una risposta.' }, response: { kind: 'free_text' } }
        : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] });
      const gate = tutor ? gates[index] : undefined;
      const split = gate ? args.indexOf(index === 0 ? 'anche' : 'domanda') : args.length;
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: args.slice(0, split) } }] }));
      void (gate?.promise ?? Promise.resolve()).then(() => {
        if (gate) response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] }));
        response.write(chunk({}, 'tool_calls'));
        response.end('data: [DONE]\n\n');
      });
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
    await page.getByLabel('Email').fill('t07-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t07-browser-password');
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
      const tutor = disclosures.find((item) => item.role === 'tutor');
      if (!tutor) throw new Error('Tutor disclosure missing');
      statuses.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'tutor', disclosureId: tutor.disclosureId }) })).status);
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`)).toEqual([201, 201, 200]);
    await page.getByLabel('Argomento').fill('Stop e coda');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Stop e coda' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Stop e coda' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
    await dialog.getByRole('button', { name: 'Studia questo nodo' }).click();
    // R13: «Studia questo nodo» opens the study view at once.
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    const composer = chat.getByLabel('Messaggio al Tutor');
    await expect(chat.getByText('Questo testo resta', { exact: false })).toBeVisible();
    await expect(chat.getByRole('button', { name: 'Ferma', exact: true })).toHaveAttribute('aria-keyshortcuts', 'Alt+.');
    // The shortcut is the composer's description; a short window keeps it off the screen, not out of the description.
    await expect(composer).toHaveAccessibleDescription(/Alt\+\./);
    await composer.focus();
    await composer.press('Alt+.');
    await expect(chat.getByText('risposta interrotta · fermata da te', { exact: true })).toBeVisible();
    await expect(chat.getByText('Questo testo resta', { exact: false })).toBeVisible();
    await expect(chat.getByRole('button', { name: 'Ferma', exact: true })).toHaveCount(0);
    await expect(chat.getByRole('button', { name: 'Riprova', exact: true })).toHaveCount(0);
    gates[0]!.resolve();

    const sent = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    await page.route('**/commands/send_tutor_message', async (route) => {
      const result = await route.fetch();
      sent.resolve();
      await received.promise;
      await route.fulfill({ response: result });
    });
    await composer.fill('Primo messaggio');
    await composer.press('Enter');
    await sent.promise;
    await composer.fill('Secondo messaggio — esatto');
    await composer.press('Control+Enter');
    await expect(chat.getByText('Secondo messaggio — esatto')).toBeVisible();
    await expect(chat.getByText('in coda', { exact: true })).toBeVisible();
    // The turn for the first message reaches the provider asynchronously after the command receipt; the queued one never does.
    await expect.poll(() => tutorCalls).toBe(2);
    received.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    const mirror = await context.newPage();
    await page.close();
    await openOnlyProject(mirror);
    await mirror.getByRole('button', { name: 'Apri conversazione' }).click();
    const reopened = mirror.getByRole('region', { name: 'Conversazione di studio' });
    await expect(reopened.getByText('Secondo messaggio — esatto')).toBeVisible();
    await expect(reopened.getByText('in coda', { exact: true })).toBeVisible();
    await expect(reopened.getByText('Come risponderesti alla', { exact: false })).toBeVisible();
    gates[1]!.resolve();
    await expect(reopened.getByText('Come risponderesti alla domanda?', { exact: true })).toHaveCount(1);
    await expect(reopened.getByText('Come risponderesti alla', { exact: false })).toHaveCount(1);
    await expect(reopened.getByText('in coda', { exact: true })).toHaveCount(0);
    await expect.poll(() => tutorCalls).toBe(3);
    gates[2]!.resolve();
    await expect(reopened.getByText('La domanda successiva aspetta una risposta.', { exact: true })).toHaveCount(1);
    await mirror.close();
  } finally {
    for (const gate of gates) gate.resolve();
    provider.closeAllConnections();
    const closed = once(provider, 'close');
    provider.close();
    await closed;
  }
});
