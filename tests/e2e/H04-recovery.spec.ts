import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { reloadConversation } from '../../packages/testing/src/browser';
import type { SendTutorMessageRequest } from '../../packages/contract/src/index';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';

const answer = 'La replica può essere in ritardo.';
const reason = 'Il primario conferma prima che la replica abbia applicato i dati.';
const direct = { name: 'explain', args: { conceptId: 'a', intent: 'socratic', presentation: { answer, reason } } };
const bad = 'Non devo comparire.';
const topic = 'x'.repeat(200);

test('da telefono chiedo subito la spiegazione, recupero una conferma smarrita e fermo un turno senza duplicare il messaggio', async ({ page, browser }) => {
  test.setTimeout(135_000);
  const hold = Promise.withResolvers<void>();
  const requests: string[] = [];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    if (requests.length === 1) return explainAnswer('La copia asincrona.');
    if (requests.length === 2) return direct;
    if (requests.length <= 5) return explainAnswer(bad);
    if (requests.length === 6) return { ...direct, hold: hold.promise };
    return explainAnswer('Di nuovo in chat.');
  });
  try {
    const chat = await openStudy(page, provider, { email: 'h04-phone@example.test', topic: 'Replica dei dati' });
    await expect(chat.getByText('La copia asincrona.', { exact: true })).toBeVisible();
    const phone = await browser.newContext({ storageState: await page.context().storageState(), hasTouch: true, viewport: { width: 320, height: 568 }, colorScheme: 'dark' });
    try {
      const tab = await phone.newPage();
      await tab.goto(page.url());
      const mobile = tab.getByRole('region', { name: 'Conversazione di studio' });
      const input = mobile.getByLabel('Messaggio al Tutor');
      const open = mobile.getByTestId('tutor-send');
      const dialog = tab.getByRole('dialog', { name: 'Guida passo passo' });
      const tell = dialog.getByRole('button', { name: 'Dimmelo' });
      const close = dialog.getByRole('button', { name: 'Torna alla chat' });
      const retry = dialog.getByRole('button', { name: 'Riprova invio' });
      const posts: SendTutorMessageRequest[] = [];
      tab.on('request', (r) => { if (r.url().endsWith('/commands/send_tutor_message')) posts.push(r.postDataJSON()); });
      await input.fill(`/socratic ${topic}`);
      await open.tap();
      await expect(dialog).toContainText(topic);
      expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await dialog.getByRole('button', { name: 'Mi blocco' }).tap();
      await expect(dialog.getByLabel('Quale parola o dato riconosci nel testo?')).toBeVisible();
      await dialog.getByRole('textbox').fill('SEGRETO-LOCALE');
      await dialog.getByRole('button', { name: 'Continua' }).tap();
      await expect(dialog).toContainText('SEGRETO-LOCALE');
      await reloadConversation(tab);
      await expect(dialog).toHaveCount(0);
      expect(posts).toEqual([]);
      expect(await tab.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('SEGRETO-LOCALE');
      await tab.setViewportSize({ width: 390, height: 844 });
      await input.fill('/socratic Ritardo della replica');
      await open.tap();
      await expect(tell).toBeInViewport({ ratio: 1 });
      await tab.route('**/commands/send_tutor_message', async (route) => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
      }, { times: 1 });
      await tell.tap();
      await expect(dialog.getByRole('alert')).toContainText('Conferma non ricevuta');
      await expect(chat.getByText(answer, { exact: false })).toContainText(reason);
      await close.tap();
      await reloadConversation(tab);
      await mobile.getByRole('button', { name: 'Verifica invio guida' }).tap();
      await expect(dialog).toContainText('Ritardo della replica');
      await expect(retry).toBeEnabled();
      await retry.tap();
      await expect(dialog).toHaveCount(0);
      await expect(mobile.getByText(answer, { exact: false })).toHaveCount(1);
      expect(posts).toHaveLength(2);
      expect(posts[1]).toEqual(posts[0]);
      expect(requests).toHaveLength(2);
      expect(tutorRequestContext(requests[1]!)).toEqual({ title: 'Alfa', conceptId: 'a', text: 'Ritardo della replica' });
      await input.fill('/socratic');
      await open.tap();
      await dialog.getByRole('textbox').fill('Dimmelo');
      await tell.tap();
      const retryTurn = mobile.getByTestId('tutor-retry-turn');
      await expect(retryTurn).toBeVisible({ timeout: 25_000 });
      await expect(mobile).not.toContainText(bad);
      await retryTurn.tap();
      await expect.poll(() => requests.length).toBe(6);
      expect(tutorRequestContext(requests[5]!)).toEqual({ title: 'Alfa', conceptId: 'a', text: 'Spiegami il concetto attuale.' });
      await mobile.getByTestId('tutor-stop').tap();
      await expect(mobile.getByText('risposta interrotta · fermata da te', { exact: true })).toBeVisible();
      hold.resolve();
      await input.fill('Riprendiamo.');
      await open.tap();
      await expect(mobile.getByText('Di nuovo in chat.', { exact: true })).toBeVisible();
      await expect(mobile.getByText(answer, { exact: false })).toHaveCount(1);
      expect(posts.map((p) => p.text)).toEqual(['Ritardo della replica', 'Ritardo della replica', 'Spiegami il concetto attuale.', 'Riprendiamo.']);
    } finally { await phone.close(); }
  } finally { hold.resolve(); await provider.close(); }
});
