import { expect, test } from '@playwright/test';

test('the administrator can inspect optional capabilities from either signed-in tab', async ({ page }) => {
  const token = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!token) throw new Error('The e2e harness did not provide a bootstrap token.');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(token);
  await page.getByLabel('Email').fill('f20-admin@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const second = await page.context().newPage();
  await second.goto('/');
  for (const tab of [page, second]) {
    const result = await tab.evaluate(async () => {
      const response = await fetch('/api/admin/capabilities');
      return { status: response.status, body: await response.json() };
    });
    expect(result.status).toBe(200);
    expect(result.body.email).toMatchObject({ available: false, reason: expect.any(String) });
  }
  await second.close();
});
