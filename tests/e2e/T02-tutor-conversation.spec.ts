import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';

let performanceId = '';
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const isTutor = body.includes('"name":"ask"');
      const name = isTutor ? 'ask' : 'propose_roadmap';
      const args = isTutor
        ? { conceptId: 'a', intent: 'Ragionare', presentation: { message: 'Che cosa proveresti per primo?' }, response: { kind: 'choice', options: ['Prima opzione', 'Seconda opzione'] } }
        : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"browser-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40,"completion_tokens":9,"total_tokens":49}}\n\n');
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

test('the study conversation accepts keyboard shortcuts and survives reopening', async ({ page }) => {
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
    const composer = chat.getByLabel('Messaggio al Tutor');
    const sendButton = chat.getByRole('button', { name: 'Invia', exact: true });
    // The messages, not the hidden text of a reply still streaming: a draft begun before the question is saved has to choose its question.
    const questions = chat.getByRole('paragraph').filter({ hasText: 'Che cosa proveresti per primo?' });
    await expect(questions).toHaveCount(1);
    await composer.fill('Primo messaggio');
    await expect(sendButton).toBeEnabled();
    await composer.press('Enter');
    await expect(composer).toHaveValue('');
    await expect(chat.getByText('Primo messaggio')).toBeVisible();
    await expect(questions).toHaveCount(2);
    await expect(chat.getByRole('button', { name: 'Prima opzione' })).toBeVisible();
    await composer.fill('Prima riga');
    await expect(sendButton).toBeEnabled();
    await composer.press('Shift+Enter');
    await composer.pressSequentially('Seconda riga');
    await expect(composer).toHaveValue('Prima riga\nSeconda riga');
    await expect(sendButton).toBeEnabled();
    await composer.press('Control+Enter');
    await expect(composer).toHaveValue('');
    await expect(chat.getByText('Prima riga Seconda riga')).toBeVisible();
    await expect(questions).toHaveCount(3);
    await composer.fill('Terzo messaggio');
    await expect(sendButton).toBeEnabled();
    await composer.press('Meta+Enter');
    await expect(composer).toHaveValue('');
    await expect(chat.getByText('Terzo messaggio')).toBeVisible();
    await expect(questions).toHaveCount(4);
    await reloadConversation(page);
    await expect(page.getByRole('region', { name: 'Conversazione di studio' }).getByText('Terzo messaggio')).toBeVisible();

    // The later question has exactly the same wording. A draft belongs to the selected entry, not the latest matching text.
    const previous = chat.getByRole('button', { name: /^Rispondi alla domanda:/ }).first();
    await previous.click();
    const selected = (await previous.getAttribute('data-testid'))!.slice('tutor-reply-'.length);
    await composer.fill('Una risposta per la prima domanda');
    await reloadConversation(page);
    await expect(composer).toHaveValue('Una risposta per la prima domanda');
    await expect(chat.getByLabel('Domanda a cui rispondi')).toBeVisible();
    const sent = page.waitForRequest('**/commands/send_tutor_message');
    await composer.press('Enter');
    expect((await sent).postDataJSON()).toMatchObject({ replyToEntryId: selected, text: 'Una risposta per la prima domanda' });
    await expect(chat.getByText('Una risposta per la prima domanda')).toBeVisible();
    await expect(chat.locator('.tutor-entry[data-author=tutor]')).toHaveCount(5);

    // An option is a separate answer. It must not take along a file selected for a draft.
    await composer.fill('Per dopo');
    await chat.getByTestId('tutor-attachments').setInputFiles({ name: 'dati.txt', mimeType: 'text/plain', buffer: Buffer.from('Una nota') });
    const choice = page.waitForRequest('**/commands/send_tutor_message');
    await chat.getByRole('button', { name: 'Prima opzione' }).click();
    expect((await choice).postDataJSON()).not.toHaveProperty('attachments');
    await expect(chat.locator('.tutor-entry[data-author=learner]').last()).toContainText('Prima opzione');
    await expect(composer).toHaveValue('Per dopo');
    await expect(chat.getByRole('list', { name: 'File da inviare' })).toContainText('dati.txt');
});
