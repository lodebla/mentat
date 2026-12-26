import { test, expect } from './support/audited-test';
import { studyEvidence } from './support/study-evidence';
import { openStudy, startProvider } from './support/fixtb-study';

test('una previsione estesa usa i controlli del Tutor; il provider del plugin non eredita credenziali', async ({ page }, info) => {
  test.setTimeout(155_000);
  const shot = studyEvidence(page, info);
  const provider = await startProvider(() => ({ name: 'artifact_school__predict', args: {
    conceptId: 'a', intent: 'Confrontare le aree', presentation: { message: 'Considera un rettangolo con lati di 5 e 3 cm.' },
    input: { base: 5, altezza: 3 },
  } }));
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const chat = await openStudy(page, provider, { email: 'plugins@example.test', topic: 'Area dei rettangoli' });
    const option = chat.getByRole('radio', { name: 'Raddoppia', exact: true });
    const reveal = 'L’area passa da 15 a 30 cm².';
    await expect(option).toBeVisible();
    await expect(chat.getByText(reveal)).toHaveCount(0);
    await option.check();
    await chat.getByTestId(/^tutor-predict-confirm-/).click();
    await expect(chat.getByRole('region', { name: 'Risultato' }).getByText(reveal, { exact: true })).toBeVisible();
    await expect(option).toBeDisabled();
    await shot('previsione');
    await page.goto('/admin');
    await page.getByRole('tab', { name: 'Modelli' }).click();
    const open = page.getByTestId('model-configure-tutor');
    await open.click();
    const preset = page.getByTestId('model-plugin-provider');
    await expect(preset).toHaveValue('');
    await preset.selectOption('school__campus');
    const endpoint = page.getByTestId('model-endpoint-credential');
    const model = page.getByTestId('model-name');
    const save = page.getByTestId('model-configuration-save');
    const summary = page.getByTestId('model-plugin-provider-summary');
    await expect(endpoint).toHaveValue('');
    await expect(save).toBeDisabled();
    await expect(summary).toContainText('non ancora scelto');
    await endpoint.selectOption({ index: 1 });
    await model.selectOption('lab-2');
    await expect(summary).toContainText('Spiegazioni');
    await expect(save).toBeEnabled();
    await summary.scrollIntoViewIfNeeded();
    await shot('provider');
    await page.getByTestId('model-access-mode-api_key').click();
    await expect(preset).toHaveValue('');
    await expect(model).toHaveValue('');
    await expect(save).toBeDisabled();
    await page.setViewportSize({ width: 390, height: 844 });
    await preset.selectOption('school__external');
    await expect(endpoint).toHaveValue('');
    await expect(model).toHaveValue('lab-3');
    await expect(save).toBeDisabled();
    await expect(summary).not.toContainText('Spiegazioni');
    await expect(summary).toContainText('Servizio con chiave');
    await summary.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await shot('credenziali-telefono');
    await preset.selectOption('school__campus');
    await endpoint.selectOption({ index: 1 });
    await model.selectOption('lab-2');
    await save.click();
    await expect(page.getByTestId('model-role')).toHaveCount(0);
    await page.reload();
    await page.getByRole('tab', { name: 'Modelli' }).click();
    await open.click();
    await expect(model).toHaveValue('lab-2');
    await expect(preset).toHaveValue('');
    await expect(endpoint).not.toHaveValue('');
  } finally { await provider.close(); }
});
