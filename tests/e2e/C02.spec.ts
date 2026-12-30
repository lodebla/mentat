import { doublePlan } from '../fixtures/coding';
import { test, expect } from './support/audited-test';
import { artifactAnswer, openStudy, startProvider } from './support/fixtb-study';

test('una tappa raggiunta non certifica le modifiche successive, e una previsione resta privata', async ({ page }) => {
  test.setTimeout(120_000);
  const plan = structuredClone(doublePlan);
  plan.stages[0]!.tests.push({ name: 'Caso  zero', source: 'assert(entry(0) === 0)' });
  const provider = await startProvider(() => artifactAnswer('Prova il primo esempio.', plan));
  const good = 'module.exports = n => n * 2;\nconsole.log(module.exports(3));';
  const release = Promise.withResolvers<void>();
  try {
    const chat = await openStudy(page, provider, { email: 'tappe@example.test', topic: 'JavaScript' });
    const open = chat.getByTestId('open-code');
    await open.click();
    const dialog = page.getByRole('dialog', { name: 'Esercizio di codice' });
    const get = (name: string) => dialog.getByTestId(`code-editor-${name}`);
    const source = get('source');
    const verify = get('test');
    const positive = get('test-Positivo');
    const negative = get('test-Negativo');
    const advance = get('advance');
    const terminal = get('terminal-input');
    await source.fill(good);
    await get('hint').locator('summary').click();
    await terminal.fill('test Caso  zero');
    await terminal.press('Enter');
    await expect(get('test-Caso  zero')).toHaveAttribute('data-state', 'passed');
    await expect(positive).toHaveAttribute('data-state', 'pending');
    await expect(advance).toHaveCount(0);
    await verify.click();
    await expect(advance).toBeEnabled();

    await page.route('**/mentat-code', async route => {
      await release.promise;
      await route.continue();
    }, { times: 1 });
    await verify.click();
    await expect(get('running')).toBeVisible();
    await expect(advance).toHaveCount(0);
    await source.press('Control+Enter');
    await expect(get('terminal-log')).not.toContainText('$ run main.js');
    await source.fill('module.exports = n => 0');
    await source.fill(good);
    release.resolve();
    await expect(get('notice')).toContainText('scartato');
    await expect(advance).toHaveCount(0);
    await verify.click();
    await advance.click();
    await expect(get('hint').locator('p')).not.toBeVisible();

    // Correct for -2 only. The previously reached stage remains accessible, not certified.
    await source.fill('module.exports = () => -4;');
    await verify.click();
    await expect(negative).toHaveAttribute('data-state', 'passed');
    await expect(get('complete')).toHaveCount(0);
    await get('review').click();
    await expect(get('progress')).toContainText('Tappa 1 di 2');
    await verify.click();
    await expect(positive).toContainText('3 deve dare 6');
    await get('stage-1').click();
    await expect(negative).toHaveAttribute('data-state', 'passed');
    await expect(get('review')).toContainText('1');
    await source.fill(good);
    await verify.click();
    await get('review').click();
    await verify.click();
    await expect(positive).toHaveAttribute('data-state', 'passed');
    await get('stage-1').click();
    await expect(get('complete')).toContainText('2 tappe');

    await get('predict').locator('summary').click();
    await get('prediction').fill('PREVISIONE-PRIVATA: 5');
    await get('run').click();
    await expect(get('log')).toHaveText('6');
    await expect(get('expected')).toContainText('PREVISIONE-PRIVATA: 5');
    await get('ask').click();
    await get('ask-question').fill('Quale caso posso provare?');
    await get('ask-output').check();
    await get('ask-submit').click();
    const draft = dialog.getByLabel('Bozza per il Tutor');
    await expect(draft).toHaveValue(/Output:\n6/);
    await expect(draft).not.toHaveValue(/PREVISIONE-PRIVATA|Test superati/);
    await dialog.getByRole('button', { name: 'Torna al codice' }).click();
    await get('run').click();
    await expect(get('expected')).toHaveCount(0);
    await expect(get('log')).toHaveText('6');
    await dialog.getByTestId('code-save').click();
    await expect(dialog.getByTestId('code-status')).toHaveText('Salvato');
    await expect(get('complete')).toBeVisible();
    await page.reload();
    await open.click();
    await expect(get('progress')).toContainText('Tappa 2');
    await expect(negative).toHaveAttribute('data-state', 'pending');
    await expect(get('complete')).toHaveCount(0);
  } finally {
    release.resolve();
    await provider.close();
  }
});
