import { createDatabase } from '../../packages/db/src/index';
import { admit, teach } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { carriesText, passArea, seedPassBeforeClock, studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('H10: guardare il compito non consuma /verify, iniziarlo sì, il testo resta nel dialogo e una prova altrove lo chiude', async ({ page }) => {
  const first = 'Calcola l’area del quadrato.';
  const review = 'Hai usato la misura del lato due volte.';
  const feedback = 'Hai scelto di non rispondere: ripartiamo dai lati.';
  const firstReply = Promise.withResolvers<void>();
  const turns = [
    { ...teach(first), hold: firstReply.promise }, teach(review),
    teach(feedback),
  ];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined, { secondNode: true });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h10-confini@example.test', topic: 'Geometria', firstReplyHeld: true });
    const input = chat.getByLabel('Messaggio al Tutor');
    const open = chat.getByTestId('tutor-send');
    try {
      await expect(chat.getByTestId('tutor-stop')).toBeVisible();
      for (const command of ['/recall', '/project']) {
        await input.fill(command);
        await expect(chat.getByTestId('tutor-command').getByRole('status')).toContainText('Il Tutor sta rispondendo');
        await expect(open).toBeDisabled();
      }
      await expect(input).toHaveValue('/project');
    } finally {
      firstReply.resolve();
    }
    await expect(chat.getByText(first, { exact: true })).toBeVisible();
    await expect(open).toBeEnabled();
    await expect(input).toHaveValue('/project');
    await input.press('Escape');
    const { client, projectId, url } = await studyProject(page);
    await page.goto('about:blank');
    for (const targetId of ['a2', 'a3', 'b1']) await seedPassBeforeClock(projectId, targetId, 2);
    const previous = await passArea(pool, client, projectId, 'a1');
    await admit(pool, projectId, 'a1', 'recall');
    const seeded = await client.getProject(projectId);
    expect(seeded.studyLevels).toEqual({ a1: 2, a2: 2, a3: 2, b1: 2 });
    expect(seeded.coveredTargets).toContain('a1');
    const evidences = async () => (await pool.query<{ exercise_id: string; target_id: string; outcome: string }>(
      'SELECT exercise_id, target_id, outcome FROM exercise_evidences WHERE project_id=$1 ORDER BY exercise_id', [projectId])).rows;
    const passes = await evidences();
    expect(passes).toContainEqual({ exercise_id: previous, target_id: 'a1', outcome: 'pass' });
    await page.goto(url);
    await expect(chat.getByText(review, { exact: true })).toBeVisible();

    const privateText = 'Scheda per il collega: misura un lato e moltiplicalo per quattro.';
    const sent: string[] = [];
    page.on('request', (request) => {
      if (carriesText(request, [privateText])) {
        sent.push(new URL(request.url()).pathname);
      }
    });
    const command = async (text: string) => {
      await input.fill(text);
      await expect(open).toBeEnabled();
      await input.press('Enter');
    };
    const capstone = page.getByRole('dialog', { name: 'Compito finale' });
    const start = capstone.getByRole('button', { name: 'Inizia il compito', exact: true });
    const choose = async () => {
      await command('/project');
      await expect(capstone.getByLabel('Cerca una competenza')).toBeVisible();
      await expect(start).toHaveCount(0);
      await capstone.getByRole('button', { name: /Risultato/ }).click();
      await expect(capstone).toContainText('Beta 1');
      await expect(start).toBeEnabled();
      await expect(capstone.getByRole('button', { name: 'Riprendi il compito', exact: true })).toHaveCount(0);
    };
    const verification = page.getByRole('dialog', { name: 'Verifica privata' });
    const recent = verification.getByText(/potresti aver già visto/);
    const verify = async () => {
      await command('/verify Beta');
      await verification.getByRole('button', { name: 'Conferma e inizia' }).click();
      await expect(verification.getByLabel('Il tuo primo tentativo')).toBeFocused();
    };

    await choose();
    await page.keyboard.press('Escape');
    await expect(capstone).toHaveCount(0);
    await verify();
    await expect(recent).toHaveCount(0);
    await page.keyboard.press('Escape');

    await choose();
    await start.click();
    await expect(capstone.getByLabel('Elaborato', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(capstone).toHaveCount(0);
    await verify();
    await expect(recent).toBeVisible();
    await page.keyboard.press('Escape');
    expect(await evidences()).toEqual(passes);

    await choose();
    await start.click();
    await capstone.getByLabel('Elaborato', { exact: true }).fill(privateText);
    await capstone.getByLabel('Previsione', { exact: true }).fill('Il collega trova il perimetro senza chiedermi nulla.');
    const other = await page.context().newPage();
    await other.goto(url);
    const otherInput = other.getByLabel('Messaggio al Tutor');
    await otherInput.fill('/practice Alfa 1');
    await otherInput.press('Enter');
    const practice = other.getByRole('dialog', { name: 'Esercizi del nodo' });
    await practice.getByRole('button', { name: /^Alfa 1/ }).click();
    await expect(practice.getByRole('heading', { name: 'Prova valutata · Livello 2', exact: true })).toBeVisible();
    await practice.getByRole('button', { name: 'Inizia la prova valutata', exact: true }).click();
    await expect(other.getByTestId('exercise-dont-know')).toBeVisible();
    const current = (await client.getProject(projectId)).exercises?.find((item) => item.phase === 'awaiting_answer');
    expect(current?.targetId).toBe('a1');
    const graded = page.locator(`[data-exercise-id="${current!.exerciseId}"]`);
    await expect(graded.getByTestId('exercise-dont-know')).toBeVisible();
    await expect(capstone).toHaveCount(0);
    await expect(other.getByTestId('exercise-panel')).toHaveAttribute('data-exercise-id', current!.exerciseId);
    await other.close();
    await page.bringToFront();
    await expect(input).toHaveCount(0);
    expect(await page.content()).not.toContain(privateText);

    await graded.getByTestId('exercise-dont-know').click();
    await expect(graded.getByRole('heading', { name: 'Non risposta: hai scelto «Non lo so»', exact: true })).toBeVisible();
    await expect(chat.getByText(feedback)).toBeVisible();
    await expect(capstone).toHaveCount(0);
    await expect(input).toHaveValue('');
    await command('/project');
    await expect(capstone.getByLabel('Cerca una competenza')).toBeVisible();
    await capstone.getByRole('button', { name: /Risultato/ }).click();
    await expect(capstone.getByRole('button', { name: 'Riprendi il compito', exact: true })).toHaveCount(0);
    await expect(capstone.getByLabel('Elaborato', { exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(capstone).toHaveCount(0);

    expect(sent).toEqual([]);
    const stored = await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]));
    expect(stored).not.toContain(privateText);
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain(privateText);
    const added = (await evidences()).filter((row) => !passes.some((p) => p.exercise_id === row.exercise_id));
    expect(added).toEqual([{ exercise_id: current!.exerciseId, target_id: 'a1', outcome: 'fail' }]);
    expect(await client.getExercise(projectId, current!.exerciseId)).toMatchObject({ answer: { kind: 'dont_know' } });
  } finally {
    await pool.end();
    await provider.close();
  }
});
