import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';

let performanceId = '';
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const tutor = body.includes('"name":"ask"');
    const name = tutor ? 'ask' : 'propose_roadmap';
    const args = JSON.stringify(tutor
      ? { conceptId: 'a', intent: 'Ragionare', presentation: { message: 'Ho ricevuto il messaggio.' }, response: { kind: 'free_text' } }
      : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Risultato', conceptIds: ['a'] }] });
    const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: args } }] }));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});
test.beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
});
test.afterAll(async () => {
  provider.closeAllConnections();
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

async function openStudy(page: Page) {
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('Bootstrap token unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('g15-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-g15-browser-password');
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
  await page.getByLabel('Argomento').fill('Allegati');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
  await page.getByTestId('create-project').click();
  const editor = page.getByRole('region', { name: 'Competenze per Allegati' });
  await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
  const input = editor.getByLabel('Competenza 1');
  performanceId = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
  await input.fill('Risultato');
  await editor.getByRole('button', { name: 'Conferma competenze' }).click();
  const review = page.getByRole('region', { name: 'Roadmap per Allegati' });
  await review.getByRole('button', { name: 'Crea la roadmap' }).click();
  await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
  await review.getByRole('button', { name: 'Approva roadmap' }).click();
  await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
  const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
  await dialog.getByRole('button', { name: 'Studia questo nodo' }).click();
  // R13: «Studia questo nodo» opens the study view at once.
  return page.getByRole('region', { name: 'Conversazione di studio' });
}

test('archives an attachment after the full warning, and restores it from «Allegati»', async ({ page }) => {
  const chat = await openStudy(page);
  await chat.getByLabel('Allega file di testo').setInputFiles([{ name: 'appunti.md', mimeType: 'text/markdown', buffer: Buffer.from('# Appunti\nil ritardo vale ms * 3\n') }]);
  await chat.getByLabel('Messaggio al Tutor').fill('Ecco i miei appunti');
  await chat.getByRole('button', { name: 'Invia' }).click();
  await expect(chat.getByText('Ecco i miei appunti')).toBeVisible();
  // «Allegati» is in the side panel, beside «Mettiti alla prova».
  await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
  const attachments = page.getByRole('complementary', { name: 'Mappa ed esercizi' }).getByRole('region', { name: 'Allegati' });
  const item = attachments.getByRole('listitem').filter({ hasText: 'allegati/appunti.md · attivo' });
  await expect(item).toHaveCount(1);
  await expect(item.getByRole('button', { name: /^Ripristina/ })).toHaveCount(0);

  // The warning comes before anything changes, and «Annulla» leaves the file active.
  await item.getByRole('button', { name: 'Archivia appunti.md' }).click();
  const notice = attachments.getByTestId('attachment-archive-notice');
  for (const part of [/Nessun esercizio del pool|esercizi? basati? su questo file/, /Non avvengono nuove letture/, /nuove somministrazioni/, /risposte del Tutor che lo citavano restano nella conversazione/, /storico/, /entro 30 giorni/, /Dopo 30 giorni il file verrà cancellato definitivamente/]) {
    await expect(notice).toContainText(part);
  }
  await notice.getByRole('button', { name: 'Annulla' }).click();
  await expect(attachments.getByTestId('attachment-archive-notice')).toHaveCount(0);
  await expect(item).toHaveCount(1);

  await item.getByRole('button', { name: 'Archivia appunti.md' }).click();
  await attachments.getByRole('button', { name: 'Conferma archiviazione' }).click();
  const archived = attachments.getByRole('listitem').filter({ hasText: 'allegati/appunti.md · archiviato' });
  await expect(archived).toContainText('ripristinabile fino al');
  await expect(archived.getByRole('button', { name: 'Archivia appunti.md' })).toHaveCount(0);

  await archived.getByRole('button', { name: 'Ripristina appunti.md' }).click();
  await expect(attachments.getByRole('listitem').filter({ hasText: 'allegati/appunti.md · attivo' })).toHaveCount(1);
  await expect(attachments.getByText('ripristinabile fino al')).toHaveCount(0);
});
