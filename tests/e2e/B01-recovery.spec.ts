import type { Locator } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { reloadConversation } from '../../packages/testing/src/browser';
import type { SendTutorMessageRequest } from '../../packages/contract/src/index';

const text = 'Scelgo la copia locale perché è più vicina.';
const first = 'Quanto ritardo sei disposto ad accettare?';
const second = 'Con quale ritardo torneresti al primario?';
const url = '**/commands/send_tutor_message';

async function expectReachable(target: Locator) {
  await expect(target).toBeInViewport({ ratio: 1 });
  await expect.poll(() => target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })).toBe(true);
}

test('la spiegazione appartiene alla sezione che la apre e una conferma persa non duplica il turno', async ({ page, browser }) => {
  test.setTimeout(140_000);
  const requests: string[] = [];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    if (requests.length === 1) return explainAnswer('Partiamo dalla replica locale.');
    if (requests.length === 2) return explainAnswer('Il primario ha scritto il dato.');
    if (requests.length >= 5 && requests.length <= 7) return explainAnswer('Ruolo fuori contratto.');
    if (requests.length === 8) return { name: 'explain', args: { conceptId: 'a', intent: 'critico', presentation: { message: 'Quando rinunceresti alla copia?' } } };
    if (requests.length === 9) return explainAnswer('Il primario risponde dopo la scrittura.');
    return { name: 'explain', args: { conceptId: 'a', intent: 'critico', presentation: { message: requests.length === 3 ? first : second } } };
  });
  try {
    const chat = await openStudy(page, provider, { email: 'b01-mobile@example.test', topic: 'Replica dei dati' });
    await expect(chat.getByText('Partiamo dalla replica locale.', { exact: true })).toBeVisible();
    const phone = await browser.newContext({ storageState: await page.context().storageState(), hasTouch: true, viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
    try {
      const tab = await phone.newPage();
      await tab.goto(page.url());
      const mobile = tab.getByRole('region', { name: 'Conversazione di studio' });
      const open = mobile.getByRole('button', { name: 'Teach Back', exact: true });
      const editor = mobile.getByLabel('Messaggio al Tutor');
      const dialog = tab.getByRole('dialog', { name: 'Teach Back', exact: true });
      const close = dialog.getByRole('button', { name: 'Riprendi lo studio' });
      const explanation = dialog.getByLabel('La tua spiegazione');
      const submit = dialog.getByRole('button', { name: 'Invia spiegazione' });
      const sent: SendTutorMessageRequest[] = [];
      tab.on('request', (request) => { if (request.url().endsWith('/commands/send_tutor_message')) sent.push(request.postDataJSON()); });
      await editor.fill('/teachback Replica locale');
      await mobile.getByTestId('tutor-send').tap();
      await expect(dialog.getByLabel('Concetto', { exact: true })).toHaveValue('Replica locale');
      await explanation.fill(text);
      await dialog.getByRole('radio', { name: 'Critico' }).tap();
      await expect(submit).toBeEnabled();
      await tab.setViewportSize({ width: 320, height: 568 });
      await submit.scrollIntoViewIfNeeded();
      await expect(submit).toBeInViewport({ ratio: 1 });
      expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const desktop = chat.getByLabel('Messaggio al Tutor');
      await desktop.fill('E il dato appena scritto?');
      await desktop.press('Enter');
      await expect(chat.getByText('Il primario ha scritto il dato.', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('alert')).toContainText('La chat è cambiata');
      await expect(submit).toBeDisabled();
      await expect(explanation).toHaveValue(text);
      await close.tap();
      expect(sent).toEqual([]);
      await tab.setViewportSize({ width: 390, height: 844 });
      await editor.fill('La mia bozza di studio');
      await open.tap();
      await explanation.fill(text);
      await dialog.getByRole('radio', { name: 'Critico' }).tap();
      await tab.route(url, async (route) => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
      }, { times: 1 });
      await submit.tap();
      await expect(dialog.getByRole('alert')).toContainText('Conferma non ricevuta');
      await expect(chat.getByText(first, { exact: true })).toBeVisible();
      await close.tap();
      await reloadConversation(tab);
      const verify = mobile.getByRole('button', { name: 'Verifica invio Teach Back' });
      await verify.tap();
      await expect(explanation).toHaveValue(text);
      await expect(dialog.getByRole('radio', { name: 'Critico' })).toBeDisabled();
      expect(sent).toHaveLength(1);
      const retry = dialog.getByRole('button', { name: 'Riprova invio' });
      await retry.tap();
      await expect(dialog).toHaveCount(0);
      expect(sent[1]).toEqual(sent[0]);
      await expect(mobile.getByText(first, { exact: true })).toHaveCount(1);
      await expect(editor).toHaveValue('La mia bozza di studio');
      expect(requests).toHaveLength(3);
      await open.tap();
      await explanation.fill('Riparto dai requisiti di lettura.');
      await dialog.getByRole('radio', { name: 'Critico' }).tap();
      await tab.route(url, (route) => route.abort('failed'), { times: 1 });
      await submit.tap();
      await expect(retry).toBeVisible();
      await retry.tap();
      await expect(mobile.getByText(second, { exact: true })).toBeVisible();
      expect(sent[3]).toEqual(sent[2]);
      expect(sent[3]?.commandId).not.toEqual(sent[0]?.commandId);
      expect(requests).toHaveLength(4);
      await open.tap();
      await explanation.fill('Una nuova spiegazione.');
      await tab.route(url, (route) => route.fulfill({ status: 409, json: { code: 'conflict', message: 'Chat superata' } }), { times: 1 });
      await submit.tap();
      await expect(dialog.getByRole('alert')).toContainText('Spiegazione non inviata');
      await expect(retry).toHaveCount(0);
      await close.tap();
      await expect(editor).toHaveValue('La mia bozza di studio');
      await expect(verify).toHaveCount(0);
      expect(requests).toHaveLength(4);
      await open.tap();
      await explanation.fill('Uso la copia se posso aspettare.');
      await dialog.getByRole('radio', { name: 'Critico' }).tap();
      await tab.route(url, async (route) => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort('failed');
      }, { times: 1 });
      await submit.tap();
      await expect(dialog.getByRole('alert')).toContainText('Conferma non ricevuta');
      await close.tap();
      const retryTutor = mobile.getByTestId('tutor-retry-turn');
      await expect(retryTutor).toBeVisible({ timeout: 25_000 });
      await expectReachable(retryTutor);
      await reloadConversation(tab);
      await verify.tap();
      await retry.tap();
      await expect(dialog).toHaveCount(0);
      await expectReachable(retryTutor);
      expect(sent[6]).toEqual(sent[5]);
      await expect(mobile.getByText('Uso la copia se posso aspettare.', { exact: true })).toHaveCount(1);
      expect(requests).toHaveLength(7);
      await expect(editor).toHaveValue('La mia bozza di studio');
      const extended = 'La mia bozza di studio\nDati in ritardo\nLetture incoerenti\nUltima scrittura\nConferma';
      await editor.fill(extended);
      await expectReachable(retryTutor);
      await retryTutor.tap();
      await expectReachable(mobile.getByText('Quando rinunceresti alla copia?', { exact: true }));
      expect(requests).toHaveLength(8);
      await expect(editor).toHaveValue(extended);

      const earlier = mobile.getByText('Il primario ha scritto il dato.', { exact: true });
      await earlier.evaluate((element) => element.scrollIntoView({ block: 'center' }));
      await expectReachable(earlier);
      await desktop.fill('E la conferma?');
      await desktop.press('Enter');
      const arrived = mobile.getByText('Il primario risponde dopo la scrittura.', { exact: true });
      await expect(arrived).toBeAttached();
      await expect(arrived).not.toBeInViewport();
      await expectReachable(earlier);
      await expect(editor).toHaveValue(extended);
    } finally { await phone.close(); }
  } finally { await provider.close(); }
});
