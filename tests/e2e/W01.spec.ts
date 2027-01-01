import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { answerReturnPlanForNewAccounts, createBootstrapCode, createTestEnvironment } from '../../packages/testing/src/index';
import { query, searchOrigin, webOrigin, webUrl } from '../fixtures/web-search';

test('la scelta delle parole è esplicita e una revoca senza ricevuta non rassicura per errore', async ({ browser }) => {
  test.setTimeout(150_000);
  const results = Promise.withResolvers<void>();
  const search = await searchOrigin(results.promise);
  const replies = [query, explainAnswer('Controlla la direzione del fascio.')];
  const provider = await startProvider((kind) => kind === 'tutor' ? replies.shift() : undefined);
  const environment = await createTestEnvironment({ startWeb: true, startWorker: true, webSearchOrigin: webOrigin, egress: search.egress });
  const context = await browser.newContext({ baseURL: environment.baseUrl! });
  try {
    await answerReturnPlanForNewAccounts(environment.databaseUrl);
    const page = await context.newPage();
    const permission = page.getByRole('checkbox', { name: 'Ricerca web del Tutor' });
    const words = page.getByLabel('Parole pubbliche');
    const chat = await openStudy(page, provider, {
      topic: 'Commessa Glicine', email: 'ricerca-esplicita@example.test', bootstrapCode: await createBootstrapCode(environment), firstReplyHeld: true,
      onMap: async () => {
        await expect(words).toHaveValue('');
        await expect(permission).toBeDisabled();
        await words.fill('Alfa 333 123 4567');
        await expect(words).toHaveAttribute('aria-invalid', 'true');
        await expect(permission).toBeDisabled();
        await words.fill('Particelle Alfa ALFA');
        await permission.press('Space');
        await expect(permission).toBeChecked();
        await expect(words).toHaveValue('particelle alfa');
      },
    });
    const progress = chat.getByRole('status').filter({ hasText: 'Sto cercando link sul web' });
    await expect(progress).toBeVisible({ timeout: 30_000 });
    results.resolve();
    await expect(chat.getByTestId(/^web-result-/)).toHaveAttribute('href', webUrl, { timeout: 30_000 });
    await expect(chat.getByText(/il Tutor non ha letto/i)).toBeVisible();
    await expect(progress).toHaveCount(0);
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await page.route('**/commands/set_web_search', (route) => route.abort('failed'), { times: 1 });
    await permission.press('Space');
    await expect(page.getByRole('alert').filter({ hasText: /revoca/ })).toBeVisible();
    await expect(permission).toBeChecked();
    await permission.press('Space');
    await expect(permission).not.toBeChecked();
    await page.reload();
    await expect(words).toHaveValue('');
    await expect(permission).toBeDisabled();
    expect(search.requests.map((request) => request.fields.q)).toEqual(['particelle alfa']);
  } finally {
    results.resolve();
    await context.close();
    await environment.close();
    await provider.close();
    await search.close();
  }
});
