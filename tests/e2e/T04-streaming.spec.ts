import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';

// Each provider gate is released by an observable browser state, never a timing delay.
test('announces state changes and complete messages, never provisional words', async ({ page }) => {
  let performanceId = '';
  let tutorCalls = 0;
  const rejected = Promise.withResolvers<void>();
  const corrected = Promise.withResolvers<void>();
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const tutor = body.includes('"name":"ask"');
      const invalid = tutor && tutorCalls++ === 0;
      const name = tutor ? (invalid ? 'explain' : 'ask') : 'propose_roadmap';
      const args = JSON.stringify(tutor
        ? invalid
          ? { conceptId: 'a', presentation: { message: 'Testo provvisorio da ritirare.' }, unexpected: true }
          : { conceptId: 'a', intent: 'Ragionare', presentation: { message: 'Che cosa proveresti per primo?' }, response: { kind: 'free_text' } }
        : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] });
      const split = tutor ? args.indexOf(invalid ? 'provvisorio' : 'proveresti') + (invalid ? 'provvisorio' : 'proveresti').length : args.length;
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: args.slice(0, split) } }] }));
      void (tutor ? (invalid ? rejected.promise : corrected.promise) : Promise.resolve()).then(() => {
        if (tutor) response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] }));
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
    await page.getByLabel('Email').fill('t04-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t04-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const statuses = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses = [];
      for (const role of ['roadmap_generator', 'tutor']) {
        statuses.push((await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) })).status);
      }
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      const tutor = disclosures.find((item) => item.role === 'tutor');
      if (!tutor) throw new Error('Tutor disclosure missing');
      statuses.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'tutor', disclosureId: tutor.disclosureId }) })).status);
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(statuses).toEqual([201, 201, 200]);
    await page.getByLabel('Argomento').fill('Streaming');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Streaming' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Streaming' });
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
    expect(await (await starting).json()).toMatchObject({ status: 'accepted' });
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByRole('status').filter({ hasText: 'Il Tutor sta rispondendo…' })).toBeVisible();
    const liveText = () => chat.locator('[aria-live="polite"], [role="status"], [role="alert"]').allTextContents();
    await expect(chat.getByText('Testo provvisorio', { exact: false })).toBeVisible();
    expect((await liveText()).join(' ')).not.toContain('Testo provvisorio');
    rejected.resolve();
    await expect(chat.getByRole('status').filter({ hasText: 'Il Tutor sta riformulando…' })).toBeVisible();
    await expect(chat.getByText('Testo provvisorio', { exact: false })).toHaveCount(0);
    await expect(chat.getByText('Che cosa proveresti', { exact: false })).toBeVisible();
    expect((await liveText()).join(' ')).not.toContain('Che cosa proveresti');
    corrected.resolve();
    const full = 'Che cosa proveresti per primo?';
    await expect(chat.getByText(full, { exact: true })).toHaveCount(1);
    await expect.poll(async () => (await liveText()).join(' ')).toContain(full);
    await expect(chat.getByRole('status')).toHaveCount(0);
    await expect(chat.getByText('Il Tutor sta riformulando…')).toHaveCount(0);
    await expect(chat.getByText('Testo provvisorio', { exact: false })).toHaveCount(0);
  } finally {
    rejected.resolve();
    corrected.resolve();
    const closed = once(provider, 'close');
    provider.close();
    await closed;
  }
});
