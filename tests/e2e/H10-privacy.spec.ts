import { createDatabase, eraseTargetedObject } from '../../packages/db/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { teach } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { seedPassBeforeClock, studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('H10: l’archivio conserva il compito, il cambio di account e la cancellazione definitiva no', async ({ page }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? teach('Scegli una strada alternativa.') : undefined);
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h10-bozza@example.test', topic: 'Spedizioni' });
    const ready = chat.getByRole('paragraph').filter({ hasText: 'Scegli una strada alternativa.' });
    await expect(ready).toBeVisible();
    const { projectId, url, client } = await studyProject(page);
    await page.goto('about:blank');
    for (const id of ['a1', 'a2', 'a3']) await seedPassBeforeClock(projectId, id, 2);
    await page.goto(url);
    await expect(ready).toBeVisible();
    const input = chat.getByLabel('Messaggio al Tutor');
    await input.fill('/project');
    await input.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Compito finale' });
    await dialog.getByRole('button', { name: /Risultato/ }).click();
    await dialog.getByLabel('Conserva in questa scheda').check();
    await dialog.getByRole('button', { name: 'Inizia il compito' }).click();
    const product = dialog.getByLabel('Elaborato', { exact: true });
    await product.fill('Consegna rinviata.');
    await dialog.getByRole('button', { name: 'Chiudi', exact: true }).click();
    const stored = () => page.evaluate(() => JSON.stringify(sessionStorage));
    await client.archiveProject(projectId, { commandId: newCommandId() });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    expect(await stored()).toContain('Consegna rinviata.');

    // Signing back in as the same learner must not erase a valid archived copy
    // when the archive cannot be checked over the network.
    await page.route('**/api/projects?includeArchived=true', (route) => route.abort());
    await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }).then(() => undefined));
    await page.goto('/login');
    await page.getByLabel(/^Email/).fill('h10-bozza@example.test');
    await page.getByLabel('Password', { exact: true }).fill('a-fixtb-browser-password');
    await page.getByTestId('login-submit').click();
    await page.waitForURL('/');
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    expect(await stored()).toContain('Consegna rinviata.');
    await page.unroute('**/api/projects?includeArchived=true');

    const opened = page.waitForEvent('popup');
    await page.evaluate(() => { window.open('/'); });
    const copy = await opened;
    await expect(copy.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    expect(await copy.evaluate(() => JSON.stringify(sessionStorage))).toContain('Consegna rinviata.');
    expect(await eraseTargetedObject(pool, { objectType: 'project', objectId: projectId, now: new Date() })).toBe('erased');
    await copy.reload();
    await expect.configure({ soft: true }).poll(() => copy.evaluate(() => JSON.stringify(sessionStorage)), { timeout: 5000 }).not.toContain('Consegna rinviata.');
    await copy.close();

    const email = 'altro-h10@example.test';
    const password = 'altro-account-h10-test';
    const result = await page.evaluate(async ({ email, password }) => {
      const created = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, birthYear: 1990, isTest: true }) });
      await fetch('/api/auth/logout', { method: 'POST' });
      return created.status;
    }, { email, password });
    expect(result).toBe(201);
    await page.goto('/login');
    await page.getByLabel(/^Email/).fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByTestId('login-submit').click();
    await page.waitForURL('/');
    await expect(page.getByTestId('telemetry-choice-submit')).toBeVisible();
    expect(await stored()).not.toContain('Consegna rinviata.');
  } finally { await pool.end(); await provider.close(); }
});
