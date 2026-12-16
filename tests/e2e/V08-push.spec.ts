import { expect, test } from './support/audited-test';

// V08: with the instance's push service configured, «Account» asks for the browser permission only when the learner chooses to. A refused
// permission is stated and stores no subscription; a granted one stores the learner's own subscription, push becomes a channel to choose,
// and removing it disables the channel. The browser's permission prompt and its vendor push service sit outside the system: the page
// answers the prompt and returns the subscription the push service would give. Server state first, then the page.
// A public address literal: registration runs the egress checks without a DNS lookup, and no delivery happens in this test.
const DEVICE = 'https://93.184.216.34/v08-e2e-device';

test('asks for the push permission on request, states a refusal, and offers push only with a stored subscription', async ({ page, context }) => {
  await page.addInitScript((device) => {
    Notification.requestPermission = async () => (localStorage.getItem('v08-e2e-permission') ?? 'denied') as NotificationPermission;
    const key = (length: number) => btoa(String.fromCharCode(...Array.from({ length }, (_, index) => index + 1))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    PushManager.prototype.subscribe = async () => ({
      endpoint: device,
      toJSON: () => ({ endpoint: device, expirationTime: null, keys: { p256dh: key(65), auth: key(16) } }),
    }) as unknown as PushSubscription;
  }, DEVICE);
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('v08-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-v08-browser-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();

  type Preferences = { enabled: boolean; channel: string | null; availableChannels: string[]; push: { permission: string; subscribed: boolean } };
  const preferences = async () => page.evaluate(async () => (await fetch('/api/account/reminder-preferences')).json() as Promise<Preferences>);
  expect(await page.evaluate(async () => (await fetch('/api/push/configuration')).json() as Promise<{ available: boolean }>)).toMatchObject({ available: true });
  await expect.poll(preferences).toMatchObject({ availableChannels: [], push: { permission: 'default', subscribed: false } });
  await page.goto('/account');
  await page.getByRole('tab', { name: 'Promemoria e piano' }).click();
  const reminder = page.getByRole('region', { name: 'Promemoria del ripasso' });
  const pushControl = reminder.getByRole('group', { name: 'Notifiche push' });

  // The learner refuses the prompt: stated, and nothing usable is stored.
  await pushControl.getByRole('button', { name: 'Attiva le notifiche push' }).click();
  await expect.poll(preferences).toMatchObject({ availableChannels: [], push: { permission: 'denied', subscribed: false } });
  await expect(pushControl.getByText('Permesso negato: nessuna notifica push.')).toBeVisible();
  await expect(pushControl.getByText('Hai negato il permesso delle notifiche')).toBeVisible();
  await expect(reminder.getByRole('radio', { name: 'Notifica push (non disponibile)' })).toBeDisabled();

  // The learner grants it: the subscription is stored and push becomes the channel to choose.
  await context.grantPermissions(['notifications']);
  await page.evaluate(() => localStorage.setItem('v08-e2e-permission', 'granted'));
  await pushControl.getByRole('button', { name: 'Attiva le notifiche push' }).click();
  await expect.poll(preferences).toMatchObject({ availableChannels: ['push'], push: { permission: 'granted', subscribed: true } });
  await expect(pushControl.getByText('Notifiche push attive per il tuo account.')).toBeVisible();
  await reminder.getByRole('checkbox', { name: 'Ricordamelo alle' }).check();
  const pushChoice = reminder.getByRole('radio', { name: 'Notifica push' });
  await expect(pushChoice).toBeEnabled();
  await pushChoice.check();
  await reminder.getByRole('button', { name: 'Salva il promemoria' }).click();
  await expect.poll(preferences).toMatchObject({ enabled: true, channel: 'push' });

  // Removing the subscription disables the channel; nothing falls back to email.
  await pushControl.getByRole('button', { name: 'Disattiva le notifiche push' }).click();
  await expect.poll(preferences).toMatchObject({ enabled: true, channel: 'push', availableChannels: [], push: { subscribed: false } });
  await expect(pushControl.getByRole('button', { name: 'Attiva le notifiche push' })).toBeVisible();
  await expect(reminder.getByRole('radio', { name: 'Notifica push (non disponibile)' })).toBeDisabled();
});
