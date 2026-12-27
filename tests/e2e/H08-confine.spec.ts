import { createDatabase } from '../../packages/db/src/index';
import { admit, teach } from '../fixtures/adaptive';
import { challengeAnswer, challengeSource } from '../fixtures/challenge';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('una prova avviata altrove chiude la sfida, senza inviare né perdere l’appunto', async ({ page }) => {
  const example = challengeAnswer.args.example;
  const appunto = 'Vorrei vedere tutte le durate.';
  const feedback = 'Controlla quanti lati ha la figura.';
  const turns = [teach(challengeSource), challengeAnswer, teach(feedback)];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h08-confine@example.test', topic: 'Misure e limiti' });
    await expect(chat.getByRole('paragraph').filter({ hasText: challengeSource })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    await admit(pool, projectId, 'a1', 'reserve');
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/challenge');
    await editor.press('Enter');
    const open = chat.getByRole('button', { name: 'Apri la sfida', exact: true });
    await open.click();
    const guide = page.getByRole('dialog', { name: 'Sfida senza voto' });
    const note = guide.getByRole('textbox');
    await note.fill(appunto);

    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', { name: 'Apri la sfida', exact: true }).click();
    const there = other.getByRole('dialog', { name: 'Sfida senza voto' });
    await expect(there.getByRole('textbox')).toHaveValue('');
    await there.getByRole('button', { name: 'Torna alla chat' }).click();
    const command = other.getByLabel('Messaggio al Tutor');
    await command.fill('/practice Alfa 1');
    await command.press('Enter');
    const dialog = other.getByRole('dialog', { name: 'Esercizi del nodo' });
    await dialog.getByRole('button', { name: /^Alfa 1/ }).click();
    await dialog.getByRole('button', { name: 'Inizia la prova valutata', exact: true }).click();
    const graded = page.getByTestId('exercise-panel');
    await expect(graded).toBeVisible();
    await expect(guide).toHaveCount(0);
    await expect(open).toHaveCount(0);
    const snapshot = await page.request.get(`/api/projects/${projectId}`);
    expect(snapshot.ok()).toBe(true);
    const body = await snapshot.text();
    for (const hidden of [appunto, example.solution, example.connection, example.limit]) expect(body).not.toContain(hidden);
    await other.close();

    await graded.getByLabel('Vero', { exact: true }).check();
    await graded.getByRole('button', { name: 'Invia', exact: true }).click();
    await graded.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    await expect(chat.getByText(feedback)).toBeVisible();
    await open.click();
    await expect(note).toHaveValue(appunto);
    await note.clear();
    await guide.getByRole('button', { name: 'Mostra una soluzione' }).click();
    await expect(guide.getByText(example.limit)).toBeVisible();
    await expect(guide).not.toContainText(appunto);
    expect((await pool.query('SELECT target_id, outcome FROM exercise_evidences WHERE project_id=$1', [projectId])).rows)
      .toEqual([{ target_id: 'a1', outcome: 'pass' }]);
  } finally {
    await pool.end();
    await provider.close();
  }
});
