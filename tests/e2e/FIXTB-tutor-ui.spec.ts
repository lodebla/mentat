// FIXTB: browser regressions of the Tutor review (tutor-B findings 8, 9, 10): concurrent failed sends keep every message,
// quick step navigation is not moved back by the echo of an older step, and steps/compare blocks carry the «checked» note.
import type { Cookie, Route } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { artifactAnswer, countStreamFacts, explainAnswer, factCount, openStudy, startProvider, type StudyProvider } from './support/fixtb-study';

const checkedNote = 'Controllato che funzioni, non che sia corretto';
const steps = { type: 'steps', steps: [{ text: 'Il primario riceve la scrittura.' }, { text: 'Il primario la registra nel log.' }, { text: 'La replica applica il log con ritardo.' }] };
const compare = { type: 'compare', alternatives: ['Replica sincrona', 'Replica asincrona'], criteria: ['Latenza delle scritture', 'Perdita di dati possibile'], cells: [['Alta', 'Bassa'], ['Nessuna', 'Sì']] };

test.describe.configure({ mode: 'serial' });

let provider: StudyProvider;
let signedIn: Cookie[] | undefined;
let tutorCalls = 0;

test.beforeAll(async () => {
  provider = await startProvider((kind) => {
    if (kind !== 'tutor') return undefined;
    const call = tutorCalls++;
    return call === 0 ? artifactAnswer('Seguiamo una scrittura passo per passo.', steps)
      : call === 1 ? artifactAnswer('Ecco il confronto completo.', compare)
        : explainAnswer('Ho ricevuto il messaggio.');
  });
});
test.afterAll(async () => { await provider.close(); });

test('puts the «checked» note under steps and compare blocks', async ({ page }) => {
  const chat = await openStudy(page, provider, { email: 'fixtb-ui@example.test', topic: 'Blocchi' });
  signedIn = await page.context().cookies();
  const block = chat.getByRole('figure', { name: 'Spiegazione a passi' });
  await expect(block.getByText('Passo 1 di 3')).toBeVisible();
  // Finding 10: the note of every published artifact, also for steps without a generated artifact inside.
  await expect(block.getByText(checkedNote, { exact: true })).toBeVisible();
  await chat.getByLabel('Messaggio al Tutor').fill('Confronta le repliche');
  await chat.getByRole('button', { name: 'Invia', exact: true }).click();
  const table = chat.getByRole('figure', { name: 'Confronto' });
  await expect(table.getByRole('table', { name: /Confronto fra Replica sincrona, Replica asincrona/ })).toBeVisible();
  await expect(table.getByText(checkedNote, { exact: true })).toBeVisible();
});

test('keeps the step of two quick presses when the echo of the first one arrives, then converges', async ({ browser }) => {
  if (!signedIn) throw new Error('The first test did not leave a signed-in session.');
  const context = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  try {
    await context.addCookies(signedIn);
    const page = await context.newPage();
    await countStreamFacts(page);
    await openOnlyProject(page);
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    const block = chat.getByRole('figure', { name: 'Spiegazione a passi' });
    await expect(block.getByText('Passo 1 di 3')).toBeVisible();
    // Two quick presses reach step 3 while the command for step 2 is still in flight.
    const held: Route[] = [];
    await page.route('**/commands/record_artifact_interaction', (route) => { held.push(route); });
    const next = block.getByRole('button', { name: 'Avanti' });
    await next.click();
    await next.click();
    await expect(block.getByText('Passo 3 di 3')).toBeVisible();
    await expect.poll(() => held.length).toBe(1);
    expect((held[0]!.request().postDataJSON() as { step: number }).step).toBe(2);
    // The commit of step 2 reaches this page through the event stream while step 3 is still the learner's last intent.
    const before = await factCount(page, 'conversation_updated');
    await held[0]!.continue();
    await expect.poll(() => factCount(page, 'conversation_updated')).toBeGreaterThan(before);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(block.getByText('Passo 3 di 3')).toBeVisible();
    await expect(block.getByText('Passo 2 di 3')).toHaveCount(0);
    await expect.poll(() => held.length).toBe(2);
    expect((held[1]!.request().postDataJSON() as { step: number }).step).toBe(3);
    await held[1]!.continue();
    await page.unroute('**/commands/record_artifact_interaction');
    await expect(block.getByText('Passo 3 di 3')).toBeVisible();
    await reloadConversation(page);
    await expect(page.getByRole('region', { name: 'Conversazione di studio' }).getByRole('figure', { name: 'Spiegazione a passi' }).getByText('Passo 3 di 3')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('keeps every message when two concurrent sends fail, each with its own command, and retries them one by one', async ({ browser }) => {
  if (!signedIn) throw new Error('The first test did not leave a signed-in session.');
  const context = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  try {
    await context.addCookies(signedIn);
    const page = await context.newPage();
    await openOnlyProject(page);
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    const held: { route: Route; commandId: string; text: string }[] = [];
    await page.route('**/commands/send_tutor_message', (route) => {
      const body = route.request().postDataJSON() as { commandId: string; text: string };
      held.push({ route, commandId: body.commandId, text: body.text });
    });
    const box = chat.getByLabel('Messaggio al Tutor');
    const send = chat.getByRole('button', { name: 'Invia', exact: true });
    await box.fill('Prima domanda');
    await send.click();
    await box.fill('Seconda domanda');
    await send.click();
    await expect.poll(() => held.length).toBe(2);
    for (const entry of held) await entry.route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'Temporarily unavailable.' }) });
    await expect(chat.getByRole('alert')).toContainText('Il messaggio non è stato inviato');
    // Both messages are still there: one back in the composer, the other in the list of unsent messages.
    const unsent = chat.getByRole('list', { name: 'Messaggi non inviati' });
    await expect.poll(async () => [await box.inputValue(), ...await unsent.getByRole('listitem').locator('span').allTextContents()].sort()).toEqual(['Prima domanda', 'Seconda domanda']);

    await page.unroute('**/commands/send_tutor_message');
    const sent: { commandId: string; text: string }[] = [];
    await page.route('**/commands/send_tutor_message', (route) => {
      sent.push(route.request().postDataJSON() as { commandId: string; text: string });
      return route.continue();
    });
    await send.click();
    await unsent.getByRole('button', { name: /^Reinvia il messaggio/ }).click();
    await expect.poll(() => sent.length).toBe(2);
    // Each retry reuses the command of its own message.
    for (const entry of sent) expect(held.find((candidate) => candidate.text === entry.text)?.commandId).toBe(entry.commandId);
    await expect(chat.getByText('Prima domanda', { exact: true })).toBeVisible();
    await expect(chat.getByText('Seconda domanda', { exact: true })).toBeVisible();
    await expect(unsent).toHaveCount(0);
  } finally {
    await context.close();
  }
});
