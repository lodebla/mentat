import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openTab, tabTo } from '../../packages/testing/src/browser';
import { newCommandId } from '../../packages/sdk/src/index';

test.beforeEach(async ({ page, baseURL }) => {
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code || !baseURL) throw new Error('The e2e harness must provide the bootstrap token and URL.');
  const headers = { origin: new URL(baseURL).origin };
  const email = 'm01-learner@example.test';
  const password = 'a-m01-learner-password';
  const setup = await page.request.post('/api/auth/bootstrap', { headers, data: { code, email, password, birthYear: 1990 } });
  if (setup.status() === 409) {
    expect(await setup.json()).toMatchObject({ error: 'bootstrap_closed' });
    const login = await page.request.post('/api/auth/login', { headers, data: { identifier: email, password } });
    expect(login.status()).toBe(200);
    return;
  }
  expect(setup.status()).toBe(201);
  await page.goto('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
});

async function seededProject(page: Page, topic: string, statements: string[]) {
  await page.goto('/account');
  const origin = new URL(page.url()).origin;
  const created = await page.request.post('/api/projects', {
    headers: { origin },
    data: { commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Leggere un bilancio', expectedCapabilities: 'Spiegare una differenza a un cliente' } },
  });
  expect(created.status()).toBe(202);
  const { projectId }: { projectId: string } = await created.json();
  const project = async (): Promise<{ status: string; performances?: { confirmed: { statement: string }[] } }> => (await page.request.get(`/api/projects/${projectId}`)).json();
  await expect.poll(async () => (await project()).status).toBe('ready');
  const confirmed = await page.request.post(`/api/projects/${projectId}/commands/confirm_performances`, {
    headers: { origin },
    data: { commandId: newCommandId(), expectedVersion: 0, performances: statements.map((statement) => ({ id: newCommandId(), statement })) },
  });
  expect(confirmed.ok()).toBe(true);
  await page.goto(`/#project-${projectId}`);
  return {
    projectId,
    server: async () => (await project()).performances?.confirmed.map(({ statement }) => statement) ?? [],
  };
}

function editorOf(tab: Page, topic: string) {
  const editor = tab.getByRole('region', { name: `Competenze per ${topic}` });
  return {
    editor,
    field: editor.getByLabel('Competenza 1', { exact: true }),
    summary: editor.getByRole('list', { name: 'Competenze confermate' }).getByRole('listitem'),
    button: (name: string) => editor.getByRole('button', { name, exact: true }),
    generate: tab.getByRole('button', { name: 'Crea la roadmap', exact: true }),
  };
}

function sentCommands(tab: Page): string[] {
  const sent: string[] = [];
  tab.on('request', (request) => {
    const command = /\/commands\/(confirm_performances|propose_performances|generate_roadmap)$/.exec(new URL(request.url()).pathname)?.[1];
    if (request.method() === 'POST' && command) sent.push(command);
  });
  return sent;
}

test('an edit of confirmed performances and the unsent experience survive a tab change and a reload, and block the roadmap until confirmed', async ({ page }) => {
  const topic = 'Bilancio di Ada';
  const { server } = await seededProject(page, topic, ['Riconoscere i dati mancanti', 'Calcolare il saldo']);
  const sent = sentCommands(page);
  const { editor, field, summary, button, generate } = editorOf(page, topic);
  const experience = editor.getByLabel('Esperienza iniziale (facoltativa)', { exact: true });
  await expect(summary).toHaveText(['Riconoscere i dati mancanti', 'Calcolare il saldo']);
  await expect(generate).toBeEnabled();

  await button('Modifica competenze').click();
  await field.fill('Separare spese ordinarie e rimborsi');
  await button('Rimuovi competenza 2').click();
  await experience.fill('Ho già preparato una fattura.');
  await expect(generate).toBeDisabled();

  await openTab(page, 'Repository');
  await openTab(page, 'Roadmap');
  await expect(field).toHaveValue('Separare spese ordinarie e rimborsi');
  await expect(editor.getByLabel('Competenza 2', { exact: true })).toHaveCount(0);
  await expect(experience).toHaveValue('Ho già preparato una fattura.');

  await page.reload();
  await expect(field).toHaveValue('Separare spese ordinarie e rimborsi');
  await expect(editor.getByLabel('Competenza 2', { exact: true })).toHaveCount(0);
  await expect(experience).toHaveValue('Ho già preparato una fattura.');
  await expect(generate).toBeDisabled();
  expect(await server()).toEqual(['Riconoscere i dati mancanti', 'Calcolare il saldo']);
  expect(sent).toEqual([]);

  await button('Conferma competenze').click();
  await expect(summary).toHaveText(['Separare spese ordinarie e rimborsi']);
  await expect(generate).toBeEnabled();
  expect(await server()).toEqual(['Separare spese ordinarie e rimborsi']);
  expect(sent).toEqual(['confirm_performances']);
});

test('a confirmation from another tab keeps the draft for an explicit choice: continue with it, or use the confirmed performances', async ({ page }) => {
  const topic = 'Spese di casa';
  const { projectId, server } = await seededProject(page, topic, ['Stimare le spese trimestrali']);
  const sent = sentCommands(page);
  const mine = editorOf(page, topic);
  const second = await page.context().newPage();
  await second.goto(`/#project-${projectId}`);
  const theirs = editorOf(second, topic);
  const confirmElsewhere = async (statement: string) => {
    await theirs.button('Modifica competenze').click();
    await theirs.field.fill(statement);
    await theirs.button('Conferma competenze').click();
    await expect(theirs.summary).toHaveText([statement]);
  };
  const expectConflict = async (draft: string, confirmed: string) => {
    await expect(mine.editor.getByRole('list', { name: 'La tua bozza' }).getByRole('listitem')).toHaveText([draft]);
    await expect(mine.editor.getByRole('list', { name: 'Versione confermata' }).getByRole('listitem')).toHaveText([confirmed]);
    await expect(mine.field).toHaveCount(0);
    await expect(mine.button('Continua con la mia bozza')).toBeVisible();
    await expect(mine.button('Usa le competenze confermate')).toBeVisible();
    await expect(mine.editor.getByRole('button', { name: 'Conferma competenze', exact: true, disabled: false })).toHaveCount(0);
    await expect(mine.generate).toBeDisabled();
  };
  await expect(theirs.summary).toHaveText(['Stimare le spese trimestrali']);

  await mine.button('Modifica competenze').click();
  await mine.field.fill('Separare spese ordinarie e rimborsi');
  await confirmElsewhere('Confrontare le fatture');
  await expectConflict('Separare spese ordinarie e rimborsi', 'Confrontare le fatture');
  await page.reload();
  await expectConflict('Separare spese ordinarie e rimborsi', 'Confrontare le fatture');

  await mine.button('Continua con la mia bozza').click();
  await expect(mine.button('Continua con la mia bozza')).toHaveCount(0);
  await expect(mine.field).toHaveValue('Separare spese ordinarie e rimborsi');
  await expect(mine.button('Conferma competenze')).toBeEnabled();
  await expect(mine.generate).toBeDisabled();
  expect(await server()).toEqual(['Confrontare le fatture']);
  expect(sent).toEqual([]);
  await mine.button('Conferma competenze').click();
  await expect(mine.summary).toHaveText(['Separare spese ordinarie e rimborsi']);
  expect(await server()).toEqual(['Separare spese ordinarie e rimborsi']);
  expect(sent).toEqual(['confirm_performances']);

  await expect(theirs.summary).toHaveText(['Separare spese ordinarie e rimborsi']);
  await mine.button('Modifica competenze').click();
  const ending = 'Confrontare prima entrate e uscite.\n'.repeat(30) + 'Scegliere i rimborsi';
  await mine.field.fill(ending);
  await mine.field.press('Control+Home');
  await confirmElsewhere('Riconoscere i dati mancanti');
  await expectConflict(ending, 'Riconoscere i dati mancanti');
  const local = mine.editor.getByRole('list', { name: 'La tua bozza' }).getByRole('listitem');
  await tabTo(page, mine.button('Continua con la mia bozza'));
  await expect(local).toBeInViewport();
  expect(await local.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await page.keyboard.press('X');
  await expect(local).toHaveText(ending);
  await expect(mine.button('Rimuovi competenza 1')).toHaveCount(0);
  await expect(mine.button('Aggiungi competenza')).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(mine.button('Usa le competenze confermate')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(mine.summary).toHaveText(['Riconoscere i dati mancanti']);
  await expect(mine.field).toHaveCount(0);
  await expect(mine.generate).toBeEnabled();
  await page.reload();
  await expect(mine.summary).toHaveText(['Riconoscere i dati mancanti']);
  expect(await server()).toEqual(['Riconoscere i dati mancanti']);
  expect(sent).toEqual(['confirm_performances']);
  await second.close();
});

test('a confirmation lost before it is sent is not sent again by a reload, and the retry reuses its command', async ({ page }) => {
  const topic = 'Fatture del trimestre';
  const { server } = await seededProject(page, topic, ['Calcolare il saldo']);
  const commandIds: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !request.url().endsWith('/commands/confirm_performances')) return;
    const { commandId }: { commandId: string } = request.postDataJSON();
    commandIds.push(commandId);
  });
  const { field, summary, button, generate } = editorOf(page, topic);

  await button('Modifica competenze').click();
  await field.fill('Separare spese ordinarie e rimborsi');
  await page.route('**/commands/confirm_performances', (route) => route.abort('failed'), { times: 1 });
  const lost = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/commands/confirm_performances'));
  await button('Conferma competenze').click();
  await lost;
  await expect(button('Conferma competenze')).toBeEnabled();
  await expect(field).toHaveValue('Separare spese ordinarie e rimborsi');

  await page.reload();
  await expect(field).toHaveValue('Separare spese ordinarie e rimborsi');
  await expect(generate).toBeDisabled();
  expect(await server()).toEqual(['Calcolare il saldo']);
  expect(commandIds).toHaveLength(1);

  await button('Conferma competenze').click();
  await expect(summary).toHaveText(['Separare spese ordinarie e rimborsi']);
  expect(await server()).toEqual(['Separare spese ordinarie e rimborsi']);
  expect(commandIds).toHaveLength(2);
  expect(commandIds[1]).toBe(commandIds[0]);
});
