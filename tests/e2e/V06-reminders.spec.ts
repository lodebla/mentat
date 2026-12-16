import { expect, test } from './support/audited-test';

// V06: without an email or push service the instance still lets the learner study. «Account» offers the reminder off, with no channel to
// choose and the reason in words; «Amministrazione» shows in Diagnostica why reminders are off. Server state first, then the page.
test('offers the reminder only on an available channel and explains in Diagnostica why reminders are off', async ({ page }) => {
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('v06-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-v06-browser-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();

  const preferences = async () => page.evaluate(async () => (await fetch('/api/account/reminder-preferences')).json() as Promise<{ enabled: boolean; availableChannels: string[] }>);
  await expect.poll(preferences).toMatchObject({ enabled: false, availableChannels: [] });
  await page.goto('/account');
  await page.getByRole('tab', { name: 'Promemoria e piano' }).click();
  const reminder = page.getByRole('region', { name: 'Promemoria del ripasso' });
  await expect(reminder.getByText('Nessun canale disponibile')).toBeVisible();
  await expect(reminder.getByRole('checkbox', { name: 'Ricordamelo alle' })).not.toBeChecked();
  await expect(reminder.getByRole('checkbox', { name: 'Ricordamelo alle' })).toBeDisabled();
  await expect(reminder.getByRole('radio', { name: 'Email (non disponibile)' })).toBeDisabled();
  await expect(reminder.getByRole('radio', { name: 'Notifica push (non disponibile)' })).toBeDisabled();
  await expect(reminder).not.toContainText(/streak|punti|\d+\s+(review|ripass)/i);

  const diagnostics = await page.evaluate(async () => (await fetch('/api/admin/diagnostics')).json() as Promise<{ reminders: { email: { available: boolean; reason: string | null } } }>);
  expect(diagnostics.reminders.email.available).toBe(false);
  await page.goto('/admin');
  await page.getByRole('tab', { name: 'Diagnostica' }).click();
  const panel = page.getByRole('region', { name: 'Diagnostica' });
  await expect(panel.getByText(`Promemoria via email: disattivati. ${diagnostics.reminders.email.reason!}`)).toBeVisible();
});
