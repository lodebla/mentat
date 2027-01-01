import { test, expect } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { studyEvidence } from './support/study-evidence';
import { answerReturnPlanForNewAccounts, createBootstrapCode, createTestEnvironment } from '../../packages/testing/src/index';
import { query, searchOrigin, webOrigin, webUrl } from '../fixtures/web-search';

test('dalla ricerca autorizzata alla fonte e alla chat, anche dopo la revoca', async ({ browser }, info) => {
  test.setTimeout(150_000);
  const search = await searchOrigin();
  const responses = [query, explainAnswer('Nel video «Particelle alfa: una dimostrazione» osserva la direzione del fascio.'),
    { ...query, args: { ...query.args, recent: true } }, explainAnswer('Ripartiamo dal fascio di particelle.')];
  const provider = await startProvider((kind) => kind === 'tutor' ? responses.shift() : undefined);
  const environment = await createTestEnvironment({ startWeb: true, startWorker: true, webSearchOrigin: webOrigin, egress: search.egress });
  const context = await browser.newContext({ baseURL: environment.baseUrl!, viewport: { width: 1360, height: 900 } });
  try {
    await answerReturnPlanForNewAccounts(environment.databaseUrl);
    const page = await context.newPage();
    const shot = studyEvidence(page, info);
    const setting = page.getByTestId(/^web-search-[0-9a-f]/);
    const toggle = async (value: boolean) => {
      const response = page.waitForResponse((res) => res.url().endsWith('/commands/set_web_search'));
      await setting.click();
      expect((await response).status()).toBe(200);
      await expect(setting).toBeChecked({ checked: value });
    };
    const chat = await openStudy(page, provider, {
      topic: 'Particelle alfa', email: 'ricerca@example.test', bootstrapCode: await createBootstrapCode(environment),
      onMap: async () => {
        await expect(setting).not.toBeChecked();
        await expect(page.getByText('ricerca.example.test', { exact: true })).toBeVisible();
        const terms = page.getByLabel('Parole pubbliche');
        await terms.fill('cliente@privato.test');
        await expect(setting).toBeDisabled();
        await terms.fill('a a');
        await expect(setting).toBeDisabled();
        await terms.fill('Particelle alfa Rutherford');
        await setting.scrollIntoViewIfNeeded();
        await shot('consenso');
        await toggle(true);
      },
    });
    const link = chat.getByTestId(/^web-result-/);
    await expect(link).toHaveAttribute('href', webUrl, { timeout: 30_000 });
    await expect(link).toHaveAttribute('rel', /noreferrer/);
    await expect(link).toContainText('Particelle alfa: una dimostrazione');
    await expect(chat.getByText(/Obiettivo: Alfa 1/)).toBeVisible();
    await link.scrollIntoViewIfNeeded();
    await shot('risultati');
    const save = chat.getByRole('button', { name: /Salva link nel Notebook: Particelle alfa/ });
    const commands: string[] = [];
    await page.route('**/commands/update_notebook', async (route) => {
      commands.push(route.request().postDataJSON().commandId);
      if (commands.length === 1) await route.abort('failed');
      else await route.continue();
    });
    await save.click();
    await expect(chat.getByRole('alert')).toContainText('Salvataggio non confermato');
    await save.click();
    const saved = chat.getByRole('link', { name: /Apri nel Notebook: Particelle alfa/ });
    await expect(saved).toBeVisible();
    expect(commands).toHaveLength(2);
    expect(commands[0]).toBeTruthy();
    expect(commands[1]).toBe(commands[0]);
    await page.reload();
    await expect(saved).toBeVisible();
    await expect(chat.getByTestId(/^web-save-/)).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await link.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shot('telefono');
    await page.setViewportSize({ width: 1360, height: 900 });
    await chat.getByLabel('Messaggio al Tutor').fill('Hai una seconda dimostrazione?');
    await chat.getByTestId('tutor-send').click();
    await expect(chat.getByText(/richiesta potrebbe .*arrivata al motore/i)).toBeVisible({ timeout: 30_000 });
    await expect(link).toHaveCount(1);
    await shot('motore-non-disponibile');
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await toggle(false);
    await expect(page.getByLabel('Parole pubbliche')).toHaveValue('particelle alfa rutherford');
    await page.getByTestId(/^project-overview-study-/).click();
    await saved.click();
    await expect(page.getByTestId('notebook-origin')).toHaveAttribute('href', webUrl);
    await expect(page.getByTestId('notebook-reader-text')).toContainText('Solo collegamento');
    await expect(page.getByTestId('notebook-origin')).toHaveText('Apri il sito');
    await expect(chat.locator('[data-notebook-target]')).toContainText('direzione del fascio');
    await shot('ritorno');
    expect(search.requests.map((request) => request.fields.q)).toEqual([query.args.query, query.args.query]);
  } finally {
    await context.close();
    await environment.close();
    await provider.close();
    await search.close();
  }
});
