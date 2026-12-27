import { createDatabase } from '../../packages/db/src/index';
import { admit, teach } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('aprire non è esercitarsi, la pratica resta nel turno e una prova altrove invalida il richiamo', async ({ page }) => {
  const question = 'Quanti lati ha il quadrato?';
  const feedback = 'Controlla quanti lati ha la figura.';
  const turns = [
    { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, response: { kind: 'free_text' } } },
    teach(feedback),
  ];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined, { secondNode: true });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h09-prova@example.test', topic: 'Geometria' });
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    await admit(pool, projectId, 'a1', 'reserve');
    const input = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Richiamo a memoria' });
    const draft = dialog.getByLabel('Cosa ricordi?', { exact: true });
    const command = async (text: string) => {
      await input.fill(text);
      await expect(chat.getByTestId('tutor-send')).toBeEnabled();
      await input.press('Enter');
    };
    const verification = page.getByRole('dialog', { name: 'Verifica privata' });
    const verify = async (name: string) => {
      await command(`/verify ${name}`);
      await verification.getByRole('button', { name: 'Conferma e inizia' }).click();
      await expect(verification.getByLabel('Il tuo primo tentativo')).toBeFocused();
    };
    const recent = verification.getByText(/potresti aver già visto/);
    await command('/recall');
    await expect(draft).toBeFocused();
    await page.keyboard.press('Escape');
    await command('/recall');
    await dialog.getByRole('button', { name: 'Non ricordo' }).click();
    await page.keyboard.press('Escape');
    await verify('Alfa');
    await expect(recent).toHaveCount(0);
    await page.keyboard.press('Escape');
    await command('/recall');
    await draft.fill('Tutti i lati sono uguali.');
    await dialog.getByRole('button', { name: 'Fissa il tentativo' }).click();
    await page.keyboard.press('Escape');
    await verify('Alfa');
    await expect(recent).toBeVisible();
    await page.keyboard.press('Escape');
    await verify('Beta');
    await expect(recent).toHaveCount(0);
    await page.keyboard.press('Escape');

    const privateText = 'La diagonale invece?';
    await command('/recall');
    await draft.fill(privateText);
    const other = await page.context().newPage();
    await other.goto(page.url());
    const otherInput = other.getByLabel('Messaggio al Tutor');
    await otherInput.fill('/verify Alfa');
    await otherInput.press('Enter');
    const separate = other.getByRole('dialog', { name: 'Verifica privata' });
    await separate.getByRole('button', { name: 'Conferma e inizia' }).click();
    await expect(separate.getByLabel('Il tuo primo tentativo')).toBeFocused();
    await expect(separate.getByText(/potresti aver già visto/)).toHaveCount(0);
    await other.keyboard.press('Escape');
    await otherInput.fill('/recall');
    await otherInput.press('Enter');
    await expect(other.getByLabel('Cosa ricordi?', { exact: true })).toHaveValue('');
    await other.keyboard.press('Escape');
    await otherInput.fill('/practice Alfa 1');
    await otherInput.press('Enter');
    const practice = other.getByRole('dialog', { name: 'Esercizi del nodo' });
    await practice.getByRole('button', { name: /^Alfa 1/ }).click();
    await practice.getByRole('button', { name: 'Inizia la prova valutata', exact: true }).click();
    const graded = page.getByTestId('exercise-panel');
    await expect(graded).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await page.content()).not.toContain(privateText);
    await other.close();
    await graded.getByLabel('Vero', { exact: true }).check();
    await graded.getByRole('button', { name: 'Invia', exact: true }).click();
    await graded.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    await expect(chat.getByText(feedback)).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await command('/recall');
    await expect(draft).toHaveValue('');
    await page.keyboard.press('Escape');
    expect((await pool.query('SELECT target_id, outcome FROM exercise_evidences WHERE project_id=$1', [projectId])).rows)
      .toEqual([{ target_id: 'a1', outcome: 'pass' }]);
  } finally {
    await pool.end();
    await provider.close();
  }
});
