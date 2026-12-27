import { teach } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { seedPassBeforeClock, studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('H10: sul telefono la bozza è facoltativa, recuperabile e cancellabile anche dopo un errore', async ({ browser, page }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? teach('Scegli una strada alternativa.') : undefined,
    { targetStatements: ['Scegli la tratta', 'Stima i tempi di percorrenza', 'Verifica l’orario di arrivo'] });
  try {
    const chat = await openStudy(page, provider, { email: 'h10-telefono@example.test', topic: 'Organizzare una consegna' });
    await expect(chat.getByText('Scegli una strada alternativa.')).toBeVisible();
    const { projectId, url } = await studyProject(page);
    await page.goto('about:blank');
    for (const targetId of ['a1', 'a2', 'a3']) await seedPassBeforeClock(projectId, targetId, 2);
    const phone = await browser.newContext({ storageState: await page.context().storageState(), isMobile: true,
      hasTouch: true, viewport: { width: 320, height: 568 }, colorScheme: 'dark' });
    try {
      const tab = await phone.newPage();
      await tab.goto(url);
      const input = tab.getByLabel('Messaggio al Tutor');
      const dialog = tab.getByRole('dialog', { name: 'Compito finale' });
      const button = (name: string) => dialog.getByRole('button', { name, exact: true });
      const choose = () => dialog.getByRole('button', { name: /Risultato/ }).tap();
      const product = dialog.getByLabel('Elaborato', { exact: true });
      const keep = dialog.getByLabel('Conserva in questa scheda');
      const sample = `Consegnare alle 7 in via del Ponte.\n${'x'.repeat(310)}`;
      const open = async () => {
        await input.fill('/pr');
        await tab.getByRole('option', { name: /^\/project / }).tap();
        await tab.getByTestId('tutor-send').tap();
        await choose();
      };
      const fits = async () => {
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await expect(button('Chiudi')).toBeInViewport({ ratio: 1 });
        await expect.poll(() => dialog.getByRole('button').evaluateAll((buttons) =>
          buttons.filter((el) => el.getBoundingClientRect().height < 44).map((el) => el.textContent))).toEqual([]);
      };
      await open();
      await expect(keep).not.toBeChecked();
      await fits();
      await button('Inizia il compito').tap();
      await product.fill(sample);
      const browserData = () => tab.evaluate(() => JSON.stringify([sessionStorage, localStorage]));
      expect(await browserData()).not.toContain('via del Ponte');
      await button('Fissa la prima versione').tap();
      const missing = dialog.getByRole('alert');
      await expect(missing).toContainText('previsione');
      await expect(missing).toBeInViewport({ ratio: 1 });
      await button('Chiudi').tap();
      await button('Annulla').tap();
      await expect(product).toHaveValue(sample);
      await button('Chiudi').tap();
      await button('Chiudi senza salvare').tap();
      await expect(dialog).toHaveCount(0);
      expect(await browserData()).not.toContain('via del Ponte');
      await open();
      await keep.check();
      await button('Inizia il compito').tap();
      await expect(product).toHaveValue('');
      await product.fill('Consegna rinviata.');
      await tab.evaluate(() => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (value.includes('via del Ponte')) {
            Storage.prototype.setItem = set;
            throw new DOMException('quota', 'QuotaExceededError');
          }
          set.call(this, key, value);
        };
      });
      await product.fill(sample);
      await expect(dialog.getByRole('alert')).toContainText('Modifiche non salvate');
      await expect(product).toHaveValue(sample);
      await product.clear();
      await button('Chiudi').tap();
      await expect(dialog).toContainText('Nella scheda può restare una versione precedente.');
      await button('Annulla').tap();
      await expect(product).toHaveValue('');
      await button('Riprova a salvare').tap();
      expect(await tab.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('Consegna rinviata.');
      await product.fill(sample);
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      await dialog.getByLabel('Previsione', { exact: true }).fill('Verifico con la ricevuta se il pacco arriva entro le 8.');
      await button('Fissa la prima versione').tap();
      await dialog.getByText('Prima versione fissata').tap();
      await expect(dialog.getByText(sample, { exact: true })).toBeVisible();
      await fits();
      await button('Chiudi').tap();
      const key = await tab.evaluate(() => Object.keys(sessionStorage).find((key) => sessionStorage.getItem(key)?.includes('via del Ponte')));
      expect(key).toBeTruthy();
      await open();
      await button('Riprendi il compito').tap();
      await expect(dialog.getByLabel('Adattamento')).toHaveValue('');
      await button('Ricomincia').tap();
      await button('Annulla').tap();
      await expect(dialog.getByLabel('Adattamento')).toHaveValue('');
      await button('Ricomincia').tap();
      await button('Elimina il lavoro').tap();
      expect(await tab.evaluate((k) => sessionStorage.getItem(k), key!)).toBeNull();
      await tab.evaluate((k) => sessionStorage.setItem(k, '{'), key!);
      await choose();
      await expect(dialog.getByRole('alert')).toContainText('copia danneggiata');
      await expect(button('Riprendi il compito')).toHaveCount(0);
      await button('Elimina copia danneggiata').tap();
      await button('Elimina il lavoro').tap();
      await tab.evaluate(() => Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } }));
      await choose();
      await expect(keep).toHaveCount(0);
      await expect(dialog.getByRole('alert')).toContainText('non permette il salvataggio');
      await button('Inizia il compito').tap();
      await expect(product).toHaveValue('');
      await product.fill('Riprova senza salvataggio.');
      await fits();
      await button('Chiudi').tap();
      await button('Chiudi senza salvare').tap();
      await expect(input).toHaveValue('');
    } finally { await phone.close(); }
  } finally { await provider.close(); }
});
