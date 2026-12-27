import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { EXERCISE_REQUEST_MESSAGE, type ProjectSnapshot } from '../../packages/contract/src/index';
import { createDatabase } from '../../packages/db/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { admit, teach } from '../fixtures/adaptive';

test('nessuna spiegazione nella nuova chat o mentre comincia una prova', async ({ page }) => {
  let turns = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (++turns === 1) return teach('Contiamo le file.');
    if (turns === 2) return teach('Ora contiamo le caselle.');
    return { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Prova sul quadrato.' } } };
  });
  const db = createDatabase(process.env.DATABASE_URL!).pool;
  try {
    const chat = await openStudy(page, provider, { email: 'h04-study@example.test', topic: 'Area' });
    await expect(chat.getByRole('paragraph').filter({ hasText: 'Contiamo le file.' })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    await admit(db, projectId, 'a1');
    const other = await page.context().newPage();
    await other.goto(page.url());
    await expect(other.getByRole('paragraph').filter({ hasText: 'Contiamo le file.' })).toBeVisible();
    const editor = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Guida passo passo' });
    const leave = dialog.getByRole('button', { name: 'Torna alla chat' });
    const tell = dialog.getByRole('button', { name: 'Dimmelo' });
    const posts: string[] = [];
    page.on('request', (r) => { if (r.url().endsWith('/commands/send_tutor_message')) posts.push(r.postDataJSON().text); });
    await editor.fill('/socratic');
    await editor.press('Enter');
    await dialog.getByRole('textbox').fill('NON-INVIARE');
    await dialog.getByRole('button', { name: 'Continua' }).click();
    await other.getByLabel('Messaggio al Tutor').fill('Cambiamo punto.');
    await other.getByLabel('Messaggio al Tutor').press('Enter');
    await expect(other.getByRole('paragraph').filter({ hasText: 'Ora contiamo le caselle.' })).toBeVisible();
    await expect(dialog.getByRole('alert')).toContainText('La chat è cambiata');
    await expect(dialog).not.toContainText('NON-INVIARE');
    await expect(tell).toHaveCount(0);
    await other.close();
    await page.bringToFront();
    await leave.click();
    await expect(editor).toBeFocused();
    expect(posts).toEqual([]);
    await expect(chat.getByRole('paragraph').filter({ hasText: 'Ora contiamo le caselle.' })).toBeVisible();
    await editor.fill('/socratic');
    await editor.press('Enter');
    await expect(tell).toBeEnabled();
    const endpoint = `/api/projects/${projectId}`;
    const dismissed = Promise.withResolvers<void>();
    await page.route('**/commands/send_tutor_message', async (route) => {
      await dismissed.promise;
      const { sessionId, expectedActivationVersion } = route.request().postDataJSON();
      const data = { commandId: newCommandId(), sessionId, expectedActivationVersion, text: EXERCISE_REQUEST_MESSAGE };
      expect((await page.request.post(`${endpoint}/commands/send_tutor_message`, { data })).ok()).toBe(true);
      await expect.poll(async () => {
        const snapshot: ProjectSnapshot = await (await page.request.get(endpoint)).json();
        return snapshot.exercises?.some((exercise) => exercise.phase === 'awaiting_answer');
      }).toBe(true);
      await route.continue();
    }, { times: 1 });
    await tell.click();
    await expect(dialog.getByRole('status')).toBeVisible();
    await leave.click();
    await expect(editor).toBeFocused();
    dismissed.resolve();
    await chat.getByRole('button', { name: 'Verifica invio guida' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Concludi la prova');
    await expect(dialog.getByRole('button', { name: 'Riprova invio' })).toHaveCount(0);
    await leave.click();
    await expect(page.getByTestId('exercise-panel')).toBeVisible();
    await expect(chat).not.toContainText('Guida · Dimmelo');
    expect(turns).toBe(3);
    const snapshot: ProjectSnapshot = await (await page.request.get(endpoint)).json();
    expect(snapshot.conversation!.entries.filter((e) => e.teachBack || e.delivery === 'queued')).toEqual([]);
  } finally { await db.end(); await provider.close(); }
});
