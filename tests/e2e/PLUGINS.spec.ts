import { test, expect } from './support/audited-test';
import { studyEvidence } from './support/study-evidence';
import { explainAnswer, openStudy, startProvider, type ProviderAnswer } from './support/fixtb-study';

test('una previsione estesa usa i controlli del Tutor; il provider del plugin non eredita credenziali', async ({ page }, info) => {
  test.setTimeout(155_000);
  const shot = studyEvidence(page, info);
  const answers: ProviderAnswer[] = [];
  const provider = await startProvider(() => answers.shift() ?? { name: 'artifact_school__predict', args: {
    conceptId: 'a', intent: 'Confrontare le aree', presentation: { message: 'Considera un rettangolo con lati di 5 e 3 cm.' },
    input: { base: 5, altezza: 3 },
  } });
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const chat = await openStudy(page, provider, { email: 'plugins@example.test', topic: 'Area dei rettangoli' });
    const option = chat.getByRole('radio', { name: 'Raddoppia', exact: true });
    const reveal = 'L’area passa da 15 a 30 cm².';
    await expect(option).toBeVisible();
    await expect(chat.getByText(reveal)).toHaveCount(0);
    // The first prediction is no longer on the page covered by live updates. Open the previous page
    // and confirm there: both the result and the accessible description must update without a reload.
    for (let i = 1; i <= 25; i++) {
      const text = `Misura registrata: ${i}.`;
      answers.push(explainAnswer(text));
      await chat.getByTestId('tutor-message').fill(`Prendi nota della misura ${i}.`);
      await chat.getByTestId('tutor-send').click();
      await expect(chat.locator('.tutor-entry').getByText(text, { exact: true })).toBeVisible();
    }
    await page.reload();
    const earlier = chat.getByRole('button', { name: 'Mostra messaggi precedenti' });
    await expect(earlier).toBeVisible();
    await expect(option).toHaveCount(0);
    await earlier.click();
    await expect(chat.getByText(reveal)).toHaveCount(0);
    await option.check();
    await chat.getByTestId(/^tutor-predict-confirm-/).click();
    await expect(chat.getByRole('region', { name: 'Risultato' }).getByText(reveal, { exact: true })).toBeVisible();
    await expect(option).toBeDisabled();
    const description = chat.getByText('Descrizione testuale', { exact: true });
    await description.click();
    await expect(chat.locator('.tutor-block details')).toContainText(`Hai scelto: Raddoppia. Risultato: ${reveal}`);
    await description.click();
    await shot('previsione');
    const metres = (cm: number) => ({ name: 'tool_school__metri', args: { cm } });
    answers.push(metres(-1), explainAnswer('Controlla il segno.'), metres(175), explainAnswer('Un metro e settantacinque.'));
    await chat.getByTestId('tutor-message').fill('E con una lunghezza negativa?');
    await chat.getByTestId('tutor-send').press('Enter');
    const failure = chat.locator('.tutor-entry').filter({ hasText: 'Controlla il segno.' });
    await expect(failure.getByText(/risultato non utilizzabile/i)).toBeVisible();
    await chat.getByTestId('tutor-message').fill('Converti 175 cm.');
    await chat.getByTestId('tutor-send').click();
    const result = chat.locator('.tutor-entry').filter({ hasText: 'Un metro e settantacinque.' });
    await expect(result.getByText(/ha ricevuto un risultato/i)).toBeVisible();
    await page.reload();
    await expect(failure.getByText(/risultato non utilizzabile/i)).toBeVisible();
    await expect(result.getByText(/ha ricevuto un risultato/i)).toBeVisible();
    await expect(chat.getByText(/Ha letto|Nodo plugin:/)).toHaveCount(0);
    await shot('strumenti-locali');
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
