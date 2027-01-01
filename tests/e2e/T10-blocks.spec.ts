import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';

test('navigates a steps block from the keyboard, keeps the reached step after reload, and reads a comparison on a narrow screen', async ({ page }, testInfo) => {
  let performanceId = '';
  let tutorCalls = 0;
  const browserErrors: string[] = [];
  page.on('pageerror', (error) => { browserErrors.push(error.message); });
  const steps = { type: 'steps', steps: [{ text: 'Il primario riceve la scrittura.' }, { text: 'Il primario la registra nel log.' }, { text: 'La replica applica il log con ritardo.' }] };
  const compare = { type: 'compare', alternatives: ['Replica sincrona', 'Replica asincrona'], criteria: ['Latenza delle scritture', 'Perdita di dati possibile'], cells: [['Alta', 'Bassa'], ['Nessuna', 'Sì']] };
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body) as { tools: { function: { name: string } }[] };
      const tutor = payload.tools.some((tool) => tool.function.name === 'explain');
      const call = tutor
        ? { name: 'artifact', args: { conceptId: 'a', intent: 'Spiegare', ...(tutorCalls++ === 0
          ? { presentation: { message: 'Seguiamo una scrittura passo per passo.' }, artifact: steps }
          : { presentation: { message: 'Ecco il confronto completo.' }, artifact: compare }) } }
        : { name: 'propose_roadmap', args: { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] } };
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('t10-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t10-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const statuses = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses = [];
      for (const role of ['roadmap_generator', 'tutor']) statuses.push((await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) })).status);
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      const tutor = disclosures.find((entry) => entry.role === 'tutor')!;
      statuses.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'tutor', disclosureId: tutor.disclosureId }) })).status);
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(statuses).toEqual([201, 201, 200]);
    await page.getByLabel('Argomento').fill('Blocchi');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
    await page.getByTestId('create-project').click();
    const editor = page.getByRole('region', { name: 'Competenze per Blocchi' });
    await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
    const input = editor.getByLabel('Competenza 1');
    performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
    await input.fill('Risultato');
    await editor.getByRole('button', { name: 'Conferma competenze' }).click();
    const review = page.getByRole('region', { name: 'Roadmap per Blocchi' });
    await review.getByRole('button', { name: 'Crea la roadmap' }).click();
    await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
    await review.getByRole('button', { name: 'Approva roadmap' }).click();
    await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
    const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
    const activation = page.waitForResponse((response) => response.url().endsWith('/commands/activate_session'));
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    expect((await activation).status()).toBe(200);
    // R13: «Studia questo nodo» opens the study view at once.
    await expect(dialog.getByTestId('study-active-node')).toHaveText('Nodo attivo: Alfa');
    await expect(dialog.getByText(/Sessione/)).toHaveCount(0);
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByText('Seguiamo una scrittura passo per passo.', { exact: true })).toBeVisible();

    const block = chat.getByRole('figure', { name: 'Spiegazione a passi' });
    await expect(block.getByText('Passo 1 di 3')).toBeVisible();
    await expect(block.getByText('Il primario riceve la scrittura.', { exact: true })).toBeVisible();
    await expect(block.getByRole('button', { name: 'Indietro' })).toBeDisabled();
    // Keyboard only: Tab to Avanti and press Enter, then arrows on the block.
    const navigator = block.getByRole('group', { name: /^Passo \d di 3$/ });
    await navigator.focus();
    await page.keyboard.press('ArrowRight');
    await expect(block.getByText('Il primario la registra nel log.', { exact: true })).toBeVisible();
    const recorded = page.waitForResponse((response) => response.url().endsWith('/commands/record_artifact_interaction') && response.request().postData()?.includes('"step":3') === true);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(block.getByRole('button', { name: 'Avanti' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(block.getByText('Passo 3 di 3')).toBeVisible();
    await expect(block.getByText('La replica applica il log con ritardo.', { exact: true })).toBeVisible();
    await expect(block.getByRole('button', { name: 'Avanti' })).toBeDisabled();
    expect((await recorded).status()).toBe(200);
    await navigator.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(block.getByText('Passo 2 di 3')).toBeVisible();
    const lastRecord = page.waitForResponse((response) => response.url().endsWith('/commands/record_artifact_interaction') && response.request().postData()?.includes('"step":3') === true);
    await page.keyboard.press('ArrowRight');
    expect((await lastRecord).status()).toBe(200);
    await expect(block.getByText('Passo 3 di 3')).toBeVisible();
    // Textual description composed by code.
    await block.getByText('Descrizione testuale').click();
    await expect(block.getByText(/Percorso in 3 passi\. Passo 1: Il primario riceve la scrittura\./)).toBeVisible();

    await reloadConversation(page);
    const reloaded = page.getByRole('region', { name: 'Conversazione di studio' }).getByRole('figure', { name: 'Spiegazione a passi' });
    await expect(reloaded.getByText('Passo 3 di 3')).toBeVisible();
    await expect(reloaded.getByText('La replica applica il log con ritardo.', { exact: true })).toBeVisible();

    await page.setViewportSize({ width: 360, height: 800 });
    const narrowChat = page.getByRole('region', { name: 'Conversazione di studio' });
    await narrowChat.getByLabel('Messaggio al Tutor').fill('Confronta le repliche');
    await narrowChat.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect(narrowChat.getByText('Ecco il confronto completo.', { exact: true })).toBeVisible();
    const table = narrowChat.getByRole('table', { name: /Confronto fra Replica sincrona, Replica asincrona/ });
    await expect(table.getByRole('columnheader', { name: 'Replica asincrona' })).toBeVisible();
    await expect(table.getByRole('rowheader', { name: 'Perdita di dati possibile' })).toBeVisible();
    await expect(table.getByRole('cell', { name: 'Bassa' })).toBeVisible();
    const region = narrowChat.getByRole('region', { name: 'Tabella di confronto' });
    expect((await region.boundingBox())!.width).toBeLessThanOrEqual(360);
    // At the last alternative the learner must still know which criterion the value belongs to.
    await region.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
    const viewport = (await region.boundingBox())!;
    const criterion = (await table.getByRole('rowheader', { name: 'Latenza delle scritture' }).boundingBox())!;
    const value = (await table.getByRole('cell', { name: 'Bassa' }).boundingBox())!;
    expect(criterion.x).toBeGreaterThanOrEqual(viewport.x);
    expect(value.x).toBeCloseTo(criterion.x + criterion.width, 0);
    expect(value.x + value.width).toBeLessThanOrEqual(viewport.x + viewport.width);
    await expect(reloaded.getByRole('button', { name: 'Indietro' })).toBeVisible();
    expect((await reloaded.getByRole('button', { name: 'Indietro' }).boundingBox())!.x).toBeLessThan(360);
    await page.screenshot({ path: testInfo.outputPath('T10-mobile.png'), fullPage: true });
    expect(browserErrors).toEqual([]);
  } finally {
    provider.closeAllConnections();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }
});
