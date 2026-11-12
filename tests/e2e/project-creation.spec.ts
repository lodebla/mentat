import { expect, test } from '@playwright/test';

test('a self-hosted administrator bootstraps, logs in without SMTP, manages an account, and sees project completion', async ({ page }, testInfo) => {
  const consoleRecords: string[] = [];
  const networkRecords: string[] = [];
  const redact = (text: string) => text.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
  page.on('console', (message) => {
    consoleRecords.push(JSON.stringify({ type: message.type(), text: redact(message.text()) }));
  });
  page.on('pageerror', (error) => {
    consoleRecords.push(JSON.stringify({ type: 'pageerror', text: redact(error.message) }));
  });
  page.on('response', (response) => {
    const { pathname } = new URL(response.url());
    networkRecords.push(JSON.stringify({
      method: response.request().method(),
      path: pathname,
      status: response.status(),
    }));
  });
  page.on('requestfailed', (request) => {
    const { pathname } = new URL(request.url());
    networkRecords.push(JSON.stringify({
      method: request.method(),
      path: pathname,
      failure: request.failure()?.errorText,
    }));
  });

  try {
    const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
    if (!code) throw new Error('The e2e harness did not provide a bootstrap token.');

    await page.goto('/bootstrap');
    await expect(page.getByTestId('bootstrap-submit')).toBeEnabled();
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('browser@example.test');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/', { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Crea un progetto vuoto' })).toBeVisible();

    await page.getByLabel('Nome progetto').fill('Progetto Playwright');
    const acceptedResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/projects') && response.request().method() === 'POST',
    );
    await page.getByTestId('create-project').click();
    const response = await acceptedResponse;
    expect(response.status()).toBe(202);
    expect(await response.json()).toMatchObject({ status: 'accepted', seq: 1 });
    await expect(page.getByRole('status')).toContainText('Progetto creato: Progetto Playwright.');
    await expect(page.getByRole('listitem')).toContainText('Pronto');
    await page.context().clearCookies();
    await page.goto('/login');
    await expect(page.getByText(/Servizi email assenti/)).toBeVisible();
    await expect(page.getByText(/reimpostarla dalla CLI dell’host/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Password dimenticata' })).toHaveCount(0);
    await page.getByLabel('Email').fill('browser@example.test');
    await page.getByLabel('Password').fill('a-browser-test-password');
    await page.getByTestId('login-submit').click();
    await page.waitForURL('/', { timeout: 10_000 });
    await expect(page.getByRole('link', { name: 'Amministrazione' })).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Account e accessi' })).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForURL('/account');
    await expect(page.getByRole('heading', { name: 'Account e accessi' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Accessi attivi' })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Chrome' }).first()).toContainText('Ultimo utilizzo');
    await expect(page.getByRole('button', { name: 'Revoca tutti gli accessi' })).toBeEnabled();
    await page.goto('/');
    await page.getByRole('link', { name: 'Amministrazione' }).click();
    await page.waitForURL('/admin');
    await expect(page.getByRole('heading', { name: 'Amministrazione dell’istanza' })).toBeVisible();
    await expect(page.getByText('Servizi email: assenti')).toBeVisible();
    await expect(page.getByText(/non i contenuti o i progressi dei learner/)).toBeVisible();
    await page.getByLabel('Email', { exact: true }).fill('learner@example.test');
    await page.getByLabel('Password iniziale (almeno 12 caratteri)').fill('a-learner-test-password');
    await page.getByRole('button', { name: 'Crea account' }).click();
    const learnerRow = page.getByRole('listitem').filter({ hasText: 'learner@example.test' });
    await expect(learnerRow).toContainText('account attivo');
    await expect(learnerRow).toContainText('email non verificata');
    await learnerRow.getByRole('button', { name: 'Disattiva account' }).click();
    await expect(learnerRow).toContainText('account disattivato');
    await expect(page.getByRole('status')).toContainText('nuovi lavori sono sospesi');
    await learnerRow.getByRole('button', { name: 'Riattiva account' }).click();
    await expect(learnerRow).toContainText('account attivo');
  } finally {
    const browserState = await page.evaluate(() => {
      const form = document.querySelector('form');
      const codeInput = document.querySelector<HTMLInputElement>('input[name="code"]');
      const passwordInput = document.querySelector<HTMLInputElement>('input[name="password"]');
      const url = new URL(location.href);
      return {
        path: url.pathname,
        queryKeys: [...url.searchParams.keys()],
        codeFilled: Boolean(codeInput?.value),
        passwordFilled: Boolean(passwordInput?.value),
        reactFormKeys: Object.keys(form ?? {}).filter((key) => key.startsWith('__react')),
      };
    }).catch(() => ({ path: 'unavailable', queryKeys: [], codeFilled: false, passwordFilled: false, reactFormKeys: [] }));
    console.log(`BROWSER_STATE ${JSON.stringify(browserState)}`);
    console.log(`BROWSER_CONSOLE_DIAGNOSTICS\n${consoleRecords.join('\n')}`);
    console.log(`BROWSER_NETWORK_DIAGNOSTICS\n${networkRecords.join('\n')}`);
    await testInfo.attach('console.jsonl', {
      body: consoleRecords.join('\n'),
      contentType: 'application/x-ndjson',
    });
    await testInfo.attach('network.jsonl', {
      body: networkRecords.join('\n'),
      contentType: 'application/x-ndjson',
    });
  }
});
