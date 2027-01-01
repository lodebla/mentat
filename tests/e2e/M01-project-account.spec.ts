import type { Page, Request } from '@playwright/test';
import { expect, test } from './support/audited-test';

const ADA = { email: 'ada@example.test', password: 'ada-browser-password' };
const BRUNO = { email: 'bruno@example.test', password: 'bruno-browser-password' };
const DRAFT = [
  ['Argomento', 'Progetto di Ada'],
  ['Cosa ti aspetti di sapere?', 'Come una scheda resta legata al suo account.'],
  ['Cosa ti aspetti di saper fare?', 'Riprendere un invio senza duplicati.'],
] as const;

async function switchAccount(page: Page, to: typeof ADA): Promise<void> {
  await page.goto('/account');
  await page.getByRole('listitem').filter({ hasText: 'Questo accesso' }).getByRole('button', { name: 'Revoca questo accesso' }).click();
  await page.waitForURL('/login');
  await page.getByLabel('Email').fill(to.email);
  await page.getByLabel('Password').fill(to.password);
  await page.getByTestId('login-submit').click();
  await page.waitForURL('/');
}

async function projectTopics(page: Page): Promise<string[]> {
  const projects = await (await page.request.get('/api/projects')).json() as Array<{ topic: string }>;
  return projects.map((project) => project.topic);
}

test('a tab left open by another account neither creates nor shows the project it was writing', async ({ page }) => {
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('The e2e harness did not provide a bootstrap token.');
  const creations: Request[] = [];
  page.context().on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/projects') creations.push(request);
  });
  const body = page.locator('body');

  await page.goto('/bootstrap');
  await expect(page.getByTestId('bootstrap-submit')).toBeEnabled();
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill(ADA.email);
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill(ADA.password);
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByTestId('create-project')).toBeEnabled();
  await page.goto('/admin');
  await page.getByRole('tab', { name: 'Account' }).click();
  await page.getByLabel('Email', { exact: true }).fill(BRUNO.email);
  await page.getByLabel('Password iniziale (almeno 12 caratteri)').fill(BRUNO.password);
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1995');
  await page.getByRole('button', { name: 'Crea account' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: BRUNO.email })).toContainText('account attivo');

  await page.goto('/');
  for (const [label, value] of DRAFT) await page.getByLabel(label).fill(value);
  await page.reload();
  for (const [label, value] of DRAFT) await expect(page.getByLabel(label)).toHaveValue(value);

  const other = await page.context().newPage();
  await switchAccount(other, BRUNO);
  await other.getByTestId('telemetry-choice-submit').click();
  await expect(other.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  await expect(other.locator('body')).toContainText(BRUNO.email);

  await page.bringToFront();
  await page.getByTestId('create-project').click();
  await expect.poll(() => creations.length).toBe(1);
  expect((await creations[0]!.response())?.status()).toBe(403);
  const reload = page.getByRole('button', { name: 'Ricarica la pagina' });
  await expect(reload).toBeFocused();
  for (const text of [ADA.email, ...DRAFT.map(([, value]) => value)]) await expect(body).not.toContainText(text, { useInnerText: true });
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Amministrazione' })).toHaveCount(0);
  expect(creations).toHaveLength(1);

  await reload.click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  await expect(body).toContainText(BRUNO.email);
  await expect(body).not.toContainText(ADA.email);
  for (const [label] of DRAFT) await expect(page.getByLabel(label)).toHaveValue('');
  await expect(page.getByTestId('create-project')).toHaveText('Crea progetto');
  expect(await projectTopics(page)).toEqual([]);

  await switchAccount(page, ADA);
  const retry = page.getByTestId('create-project');
  await expect(retry).toHaveText('Riprova creazione');
  await expect(retry).toBeEnabled();
  for (const [label, value] of DRAFT) await expect(page.getByLabel(label)).toHaveValue(value);
  expect(creations).toHaveLength(1);

  await retry.click();
  await expect.poll(() => creations.length).toBe(2);
  expect((await creations[1]!.response())?.status()).toBe(202);
  await expect(page.getByRole('status').filter({ hasText: `Progetto creato: ${DRAFT[0][1]}.` })).toBeVisible();
  expect(creations[1]!.postDataJSON().commandId).toBe(creations[0]!.postDataJSON().commandId);
  expect(creations).toHaveLength(2);
  expect(await projectTopics(page)).toEqual([DRAFT[0][1]]);
});
