import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Cookie, Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';

let performanceId = '';
let signedIn: Cookie[] | undefined;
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
  await page.getByLabel('Email').fill('g13-live@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-g13-live-password');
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
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  // R13: «Studia questo nodo» opens the study view at once.
  return page.getByRole('region', { name: 'Conversazione di studio' });
}

// The second test continues in the account the first one created.
test.describe.configure({ mode: 'serial' });

/**
 * The pool events of the exercises refetch the whole snapshot, so they would show the new attachment even if the
 * conversation event alone did not: this page never subscribes to them, which isolates the event under test.
 */
async function withoutExerciseEvents(page: Page) {
  await page.addInitScript(() => {
    const listen = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (this: EventSource, type: string, ...rest: unknown[]) {
      if (type.startsWith('exercise_')) return;
      return (listen as (...all: unknown[]) => void).call(this, type, ...rest);
    } as typeof EventSource.prototype.addEventListener;
  });
}

test('lists a confirmed upload in «Allegati» at once, in the sending tab and in another one, without a reload', async ({ page }) => {
  await withoutExerciseEvents(page);
  const chat = await openStudy(page);
  await expect(chat.getByText('Ho ricevuto il messaggio.')).toBeVisible();
  signedIn = await page.context().cookies();

  const other = await page.context().newPage();
  await withoutExerciseEvents(other);
  await openOnlyProject(other);
  await other.getByRole('button', { name: 'Apri conversazione' }).click();
  // «Allegati» is in the side panel: the other tab keeps it open while the first one sends.
  const panelOf = (tab: Page) => tab.getByRole('complementary', { name: 'Mappa ed esercizi' }).getByRole('region', { name: 'Allegati' });
  await other.getByRole('button', { name: 'Esercizi', exact: true }).click();
  await expect(panelOf(other).getByText('Nessun allegato in questo progetto.')).toBeVisible();

  await chat.getByLabel('Allega file di testo').setInputFiles([{ name: 'appunti.txt', mimeType: 'text/plain', buffer: Buffer.from('un appunto') }]);
  await chat.getByLabel('Messaggio al Tutor').fill('Ecco il mio appunto');
  await chat.getByRole('button', { name: 'Invia' }).click();
  await expect(chat.getByText('Ecco il mio appunto')).toBeVisible();
  await expect(chat.getByText(/Il contenuto verrà inviato a:/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
  for (const attachments of [panelOf(page), panelOf(other)]) {
    await expect(attachments.getByRole('listitem').filter({ hasText: 'allegati/appunti.txt · attivo' })).toHaveCount(1);
    await expect(attachments.getByText('Nessun allegato in questo progetto.')).toHaveCount(0);
  }
});

test('retries a failed message with the file selected now: the same bytes keep the command, other bytes make a new one', async ({ browser }) => {
  if (!signedIn) throw new Error('The previous test did not leave a signed-in session.');
  const context = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  await context.addCookies(signedIn);
  const page = await context.newPage();
  const sent: { commandId: string; attachments: { name: string; contentBase64: string }[] }[] = [];
  const confirm = Promise.withResolvers<void>();
  await page.route('**/commands/send_tutor_message', async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length <= 2) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'Temporarily unavailable.' }) });
    else {
      const response = await route.fetch();
      await confirm.promise;
      await route.fulfill({ response });
    }
  });
  await openOnlyProject(page);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  const picker = chat.getByLabel('Allega file di testo');
  const select = (text: string) => picker.setInputFiles([{ name: 'ripasso.txt', mimeType: 'text/plain', buffer: Buffer.from(text) }]);
  const send = async () => { await chat.getByLabel('Messaggio al Tutor').fill('Ecco il ripasso'); await chat.getByRole('button', { name: 'Invia' }).click(); };

  await select('prima versione');
  await send();
  await expect(chat.getByRole('alert')).toContainText('Il messaggio non è stato inviato');
  await send();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]!.commandId).toBe(sent[0]!.commandId);

  await select('seconda versione');
  await send();
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2]!.commandId).not.toBe(sent[0]!.commandId);
  expect(Buffer.from(sent[2]!.attachments[0]!.contentBase64, 'base64').toString('utf8')).toBe('seconda versione');
  // The earlier upload's receipt must not clear a selection made in the meantime, even when the file name is the same.
  await select('terza versione');
  const received = page.waitForResponse('**/commands/send_tutor_message');
  confirm.resolve();
  expect((await received).ok()).toBe(true);
  await expect(chat.getByText('Ecco il ripasso')).toBeVisible();
  await expect(chat.getByTestId('tutor-ask-exercise')).toBeEnabled();
  await expect(chat.getByRole('list', { name: 'File da inviare' })).toContainText('ripasso.txt');
  expect(await picker.evaluate((input: HTMLInputElement) => input.files?.[0]?.text())).toBe('terza versione');
  await page.getByRole('button', { name: 'Esercizi', exact: true }).click();
  const attachments = page.getByRole('complementary', { name: 'Mappa ed esercizi' }).getByRole('region', { name: 'Allegati' });
  await expect(attachments.getByRole('listitem').filter({ hasText: 'allegati/ripasso.txt · attivo' })).toHaveCount(1);
  await context.close();
});
