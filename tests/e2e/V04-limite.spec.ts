import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

const question = 'Quale condizione controlleresti per prima?';
const openQuestion = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } };
const rule = 'Una copia serve se si riesce a ripristinarla in tempo.';

test('su telefono il limite è facoltativo, distinto e rettificabile anche iniziando dal caso', async ({ page, browser }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? openQuestion : undefined, { secondNode: true });
  try {
    const chat = await openStudy(page, provider, { email: 'v04-esempio@example.test', topic: 'La scala della prova' });
    await expect(chat.getByRole('paragraph').filter({ hasText: question })).toBeVisible();
    const phone = await browser.newContext({ storageState: await page.context().storageState(), hasTouch: true, viewport: { width: 320, height: 568 }, colorScheme: 'dark', reducedMotion: 'reduce' });
    try {
      const tab = await phone.newPage();
      await tab.goto(page.url());
      const input = tab.getByLabel('Messaggio al Tutor');
      const dialog = tab.getByRole('dialog', { name: 'Verifica privata' });
      const button = (name: string) => dialog.getByRole('button', { name, exact: true });
      const result = dialog.getByRole('status');
      const pick = (group: RegExp, name: string) => dialog.getByRole('group', { name: group }).getByRole('radio', { name, exact: true }).tap();
      const more = button('Aggiungi esempio e limite');
      const extra = dialog.getByLabel('Esempio e limite (facoltativo)');
      const begin = async (name: string) => {
        await input.fill(`/verify ${name}`);
        await expect(tab.getByTestId('tutor-send')).toBeEnabled();
        await input.press('Enter');
        await dialog.getByRole('radio', { name: 'Usarlo in un caso' }).tap();
        await button('Conferma e inizia').tap();
        if (name === 'Alfa') await button('Cambia caso').tap();
        const answer = name === 'Alfa'
          ? 'Dieci copie rallentano la lettura. Misuro il tempo di ripristino.'
          : 'La verifica deve seguire la copia. Controllo gli orari nel registro.';
        await dialog.getByLabel(/Il tuo primo tentativo|La tua risposta/).fill(answer);
        await button('Prova anche a memoria').tap();
        await expect(more).toHaveCount(0);
        await dialog.getByLabel('Il tuo secondo tentativo').fill(rule);
        await more.tap();
        await expect(extra).toBeFocused();
        await expect(extra).toHaveValue('');
        await expect(dialog).not.toContainText(rule);
        await expect(dialog).not.toContainText(answer);
        await expect(dialog.getByText('Risposte precedenti')).toHaveCount(0);
        await expect(dialog.getByRole('status')).toHaveCount(0);
      };
      await begin('Alfa');
      const explanation = 'Pensa a due archivi. Un secondo ripristino è utile solo se la linea regge entrambi.';
      await extra.fill(explanation);
      await button('Termina e rivedi').tap();
      await expect(dialog.getByText(explanation, { exact: true })).toBeVisible();
      await expect(dialog.getByRole('textbox')).toHaveCount(0);
      await pick(/Il tuo esempio/, 'Sì');
      await pick(/Hai mostrato quale condizione/, 'Sì');
      await expect(result).toContainText('Non misurato');
      await pick(/a memoria coincide/, 'Sì');
      await expect(result).toContainText('da una prova a dieci');
      await expect(result).toContainText(/Cosa prevedi.*Quale dato ti smentirebbe/);
      await pick(/Hai applicato la regola.*dieci/, 'Sì');
      await expect(result).toContainText(/previsione.*dato che potrebbe smentirla/);
      await pick(/Era un caso nuovo/, 'Sì');
      await expect(result).toContainText('Confermato da te · 5/5');
      await expect(result).toContainText('ricordo nel tempo');
      await expect(result.getByText('Confermato da te · 5/5')).toBeInViewport();
      await expect(dialog.getByRole('group', { name: /Era un caso nuovo/ }).getByRole('radio', { name: 'Sì' })).toBeInViewport({ ratio: 1 });
      await pick(/Hai mostrato quale condizione/, 'Non so');
      await expect(result).toContainText('Confermato da te · 4/5');
      await expect(result).toContainText('limite della regola');
      await pick(/Hai mostrato quale condizione/, 'No');
      await expect(result).toContainText('non chiarisce ancora il limite');
      await pick(/Hai mostrato quale condizione/, 'Sì');
      await pick(/Il tuo esempio/, 'No');
      await expect(result).toContainText('Confermato da te · 4/5');
      await pick(/Il tuo esempio/, 'Sì');
      await pick(/Hai applicato la regola/, 'Non so');
      await expect(result).toContainText('Provvisorio');
      await expect(result).not.toContainText(/\d\/5/);
      await dialog.getByText('Come leggere la scala da 0 a 5').tap();
      await expect(dialog.getByText(/Ho anche scritto un esempio per chi inizia/)).toBeVisible();
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await button('Torna alla chat').tap();
      await expect(input).toBeFocused();
      await begin('Beta');
      await extra.fill(rule.toUpperCase());
      await button('Termina e rivedi').tap();
      await expect(dialog).toContainText('Manca un testo distinto');
      await expect(dialog.getByRole('radio', { name: 'Sì', exact: true })).toHaveCount(3);
      await pick(/a memoria coincide/, 'Sì');
      await pick(/Hai applicato la regola.*invertito i passaggi.*senza rifare il lavoro/, 'Sì');
      await expect(result).toContainText('la relazione da preservare e come controllarla');
      await pick(/Era un caso nuovo/, 'Sì');
      await expect(result).toContainText('Confermato da te · 4/5');
    } finally { await phone.close(); }
  } finally { await provider.close(); }
});
