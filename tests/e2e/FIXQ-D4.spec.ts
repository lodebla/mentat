import { expect, test } from './support/audited-test';

test('learner text wraps on the project dashboard at mobile width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const token = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!token) throw new Error('Bootstrap token unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(token);
  await page.getByLabel('Email').fill('fixq-d4@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  const topic = 'a'.repeat(100);
  const answer = 'x'.repeat(5000);
  await page.getByLabel('Argomento').fill(topic);
  await page.getByLabel('Cosa ti aspetti di sapere?').fill(answer);
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill(answer);
  await page.getByTestId('create-project').click();
  await expect(page.getByRole('region', { name: `Competenze per ${topic}` })).toBeVisible();
  const checkWidth = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  };
  await checkWidth();
  await page.reload();
  await expect(page.getByRole('region', { name: `Roadmap per ${topic}`, exact: true })).toBeVisible();
  await checkWidth();
});
