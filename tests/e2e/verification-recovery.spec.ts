import { expect, test } from '@playwright/test';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { createSmtpCapture } from '../fixtures/smtp';

test('the first administrator can verify and sign in after a failed delivery and an invalid link', async ({ page }) => {
  const mail = await createSmtpCapture({ refuseFirst: true });
  let environment: TestEnvironment | undefined;
  try {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false, smtp: { url: mail.url, from: 'no-reply@example.test' } });
    const { baseUrl } = environment;
    const email = 'owner@example.test';
    const password = 'a-browser-verification-password';
    await page.goto(`${baseUrl}/bootstrap`);
    await expect(page.getByTestId('bootstrap-submit')).toBeEnabled();
    await page.getByLabel('Codice monouso').fill(await createBootstrapCode(environment));
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill(password);
    await page.getByTestId('bootstrap-submit').click();
    await expect(page.getByText(/Account creato, ma l’email non è partita/)).toBeVisible();
    await expect(page.getByTestId('bootstrap-submit')).toHaveCount(0);
    const resend = page.getByRole('button', { name: 'Invia un nuovo link' });
    await expect(page.getByLabel('Email da verificare')).toHaveValue(email);
    await resend.click();
    await expect(page.getByText(/riceverai un nuovo link/)).toBeVisible();
    expect(mail.messages).toHaveLength(1);

    const login = async () => {
      await page.getByRole('link', { name: 'Vai all’accesso' }).click();
      await expect(page.getByTestId('login-submit')).toBeEnabled();
      await page.getByLabel('Email', { exact: true }).fill(email);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByTestId('login-submit').click();
    };
    await login();
    await expect(page.getByText(/Verifica l’indirizzo email prima di accedere/)).toBeVisible();
    await expect(resend).toBeVisible();
    await resend.click();
    await expect(page.getByText(/riceverai un nuovo link/)).toBeVisible();
    expect(mail.messages).toHaveLength(2);
    const link = (index: number) => {
      const token = mail.messages[index]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!token) throw new Error('Verification link missing');
      return `${baseUrl}/verify-email?token=${token}`;
    };
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto(link(0));
    await page.getByRole('button', { name: 'Verifica email' }).click();
    await expect(page.getByText(/Link non valido, scaduto o già usato/)).toBeVisible();
    await expect(resend).toBeVisible();
    await page.goto(link(1));
    await page.getByRole('button', { name: 'Verifica email' }).click();
    await expect(page.getByText(/Indirizzo verificato/)).toBeVisible();
    const zoneSaved = page.waitForResponse((response) => response.request().method() === 'PUT' && response.url().endsWith('/api/account/time-zone') && response.ok());
    await login();
    await expect(page.getByRole('heading', { name: 'Prima scelta sulla telemetria' })).toBeVisible();
    await zoneSaved;
  } finally {
    await environment?.close();
    await mail.close();
  }
});
