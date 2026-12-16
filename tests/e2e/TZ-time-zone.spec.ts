import { expect, test } from './support/audited-test';

// TZ: at first access the browser's time zone becomes the account's without asking; the learner sees it in the profile and changes it
// there, the reminders show the same one, and today's plan stays as it is (fixed server clock: 2026-01-02T03:04:05Z). Server state
// first, then the page.
test.use({ timezoneId: 'America/Los_Angeles' });

test('saves the browser time zone at first access and lets the learner change it in the profile, keeping today\'s plan', async ({ page }) => {
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('tz-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-tz-browser-password');
  // The first plan the page itself asks for, at its first load: it must already be dated in the browser's zone.
  const firstPlan = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/review-plan' && response.request().method() === 'GET');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');

  const timeZone = async () => page.evaluate(async () => (await fetch('/api/account/time-zone')).json() as Promise<{ timeZone: string | null }>);
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  await expect.poll(timeZone).toEqual({ timeZone: 'America/Los_Angeles' });
  // 03:04 UTC of 2 January is still 1 January in Los Angeles: the page waited for the zone before asking for the plan.
  expect(await (await firstPlan).json()).toMatchObject({ version: 1, planDay: '2026-01-01', timeZone: 'America/Los_Angeles' });
  const plan = async () => page.evaluate(async () => (await fetch('/api/review-plan')).json() as Promise<{ version: number; planDay: string }>);
  const today = await plan();
  expect(today).toMatchObject({ version: 1, planDay: '2026-01-01' });

  await page.goto('/account');
  const card = page.getByRole('region', { name: 'Fuso orario' });
  const select = card.getByRole('combobox', { name: 'Fuso orario' });
  await expect(select).toHaveValue('America/Los_Angeles');
  await expect(card.getByText('Attuale: America/Los_Angeles.')).toBeVisible();
  await select.selectOption('Asia/Tokyo');
  await card.getByRole('button', { name: 'Salva il fuso orario' }).click();
  await expect.poll(timeZone).toEqual({ timeZone: 'Asia/Tokyo' });
  await expect(card.getByRole('status')).toHaveText('Fuso orario salvato: Asia/Tokyo. Il piano di oggi resta com’è; il nuovo fuso vale dal giorno dopo.');
  await expect(card.getByText('Attuale: Asia/Tokyo.')).toBeVisible();
  expect(await plan()).toMatchObject({ version: today.version, planDay: today.planDay });

  // A reload sends nothing over the learner's choice.
  await page.reload();
  await expect(select).toHaveValue('Asia/Tokyo');
  expect(await timeZone()).toEqual({ timeZone: 'Asia/Tokyo' });

  await page.getByRole('tab', { name: 'Promemoria e piano' }).click();
  await expect(page.getByRole('region', { name: 'Promemoria del ripasso' }).getByText('L’ora segue il fuso orario del profilo: Asia/Tokyo.')).toBeVisible();

  // Two learners without a zone, whose browser's request never answers, or fails: the page waits at most 2 s, then loads the plan in
  // UTC; the zone stays unset and is sent again at the next access.
  const created = await page.evaluate(async () => Promise.all(['tz-slow@example.test', 'tz-failed@example.test'].map(async (email) => (await fetch('/api/admin/accounts', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'a-tz-learner-password', birthYear: 1990, isTest: true }),
  })).status)));
  expect(created).toEqual([201, 201]);
  for (const [email, answer] of [['tz-slow@example.test', 'never'], ['tz-failed@example.test', 'abort']] as const) {
    const login = await page.evaluate(async (identifier) => {
      await fetch('/api/auth/logout', { method: 'POST' });
      return (await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password: 'a-tz-learner-password' }) })).status;
    }, email);
    expect(login).toBe(200);
    let sent = 0;
    await page.route('**/api/account/time-zone', async (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      sent += 1;
      if (answer === 'abort') return route.abort('failed');
      // `never`: the request stays unanswered.
    });
    const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/review-plan' && response.request().method() === 'GET');
    await page.goto('/');
    await page.getByTestId('telemetry-choice-submit').click();
    expect(await (await loaded).json()).toMatchObject({ planDay: '2026-01-02', timeZone: 'UTC' });
    await expect(page.getByTestId('today-empty')).toBeVisible();
    expect(sent).toBeGreaterThan(0);
    expect(await timeZone()).toEqual({ timeZone: null });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});
