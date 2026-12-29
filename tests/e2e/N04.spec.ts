import { expect, test } from './support/audited-test';
import { administered } from './support/e12-administered';
import { newCommandId } from '../../packages/sdk/src/index';

// A real exercise awaits an answer. Neither recalling its text nor saving it is an answer.
test('una spiegazione del Notebook non risponde alla prova aperta, nemmeno se ripete la fonte', async ({ page }) => {
  const { client, projectId, close } = await administered(page, 'richiamo@example.test');
  try {
    const quote = 'LEFT JOIN conserva tutte le righe a sinistra.';
    const markdown = `${quote}\n\n${quote}`;
    const initial = await client.getProject(projectId);
    const exercise = initial.exercises!.find((item) => item.phase === 'awaiting_answer')!;
    const progress = async () => {
      const { history, currentMastery, observedRecall, fsrs } = await client.getProgressReading(projectId);
      return { history, currentMastery, observedRecall, fsrs };
    };
    const before = await progress();
    const notebook = () => client.getNotebook(projectId);
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown } });
    const { sourceId, version } = (await notebook()).sources[0]!;
    const start = markdown.lastIndexOf(quote);
    const book = page.getByTestId('notebook-page');
    const reader = book.getByTestId('notebook-reader-text');
    const dialog = book.getByRole('dialog');
    const field = dialog.getByRole('textbox');
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    await page.getByTestId(`study-section-notebook-${projectId}`).click();
    await book.getByRole('button', { name: 'Apri la fonte' }).click();
    await book.getByTestId('notebook-tutor').click();

    async function selectSecond() {
      await reader.focus();
      await page.keyboard.press('Alt+ArrowDown');
      await page.keyboard.press('Alt+ArrowDown');
      await page.keyboard.press('Enter');
      await expect(book.getByTestId('notebook-reader-highlight')).toBeFocused();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await expect(field).toBeFocused();
      await expect(field).toHaveValue('');
      expect(await book.ariaSnapshot()).not.toContain(quote);
      expect(await page.evaluate(() => getSelection()?.toString())).toBe('');
    }

    await selectSecond();
    await expect(button('Confronta con il testo')).toBeDisabled();
    await button('Rileggi il brano').click();
    await expect(dialog.getByRole('blockquote')).toHaveText(quote);
    await field.fill(quote);
    await expect(field).toHaveAccessibleName('La tua nota');
    await expect(dialog.getByText('Primo tentativo')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(reader).toBeFocused();
    expect((await notebook()).marks).toEqual([]);

    await selectSecond();
    await field.fill(quote);
    await button('Confronta con il testo').click();
    await expect(field).toHaveAccessibleDescription(/stesse parole/);
    await expect(button('Salva come nota')).toBeEnabled();
    const revision = 'Anche senza una corrispondenza a destra, resta la riga a sinistra.';
    await field.fill(revision);
    await dialog.getByText('Primo tentativo').click();
    await expect(dialog.locator('details')).toContainText(quote);
    await button('Il brano non basta').click();
    await expect(button('Salva il dubbio')).toBeDisabled();
    await field.fill('Quante righe ottengo se ci sono due corrispondenze?');
    await button('Torna al confronto').click();
    await expect(field).toHaveValue(revision);
    expect((await notebook()).marks).toEqual([]);

    // Lose the response after the real commit, not the request. Retrying must not create another note.
    await page.route('**/commands/update_notebook', async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort('failed');
    }, { times: 1 });
    await button('Salva come nota').click();
    await expect(dialog.getByRole('alert')).toContainText(/conferma/i);
    await expect(field).toHaveValue(revision);
    await expect(field).not.toBeEditable();
    await button('Riprova').click();
    await expect(dialog).toHaveCount(0);
    expect((await notebook()).marks).toMatchObject([
      { kind: 'note', note: revision, quote, sourceId, version, start, end: start + quote.length },
    ]);

    // A second attempt loses the request itself. A new source version must not accept its retry.
    await selectSecond();
    const unsent = 'Che cosa succede se ci sono due righe a destra?';
    await field.fill(unsent);
    await button('Confronta con il testo').click();
    await page.route('**/commands/update_notebook', (route) => route.abort('failed'), { times: 1 });
    await button('Salva come nota').click();
    await expect(button('Riprova')).toBeEnabled();
    await client.updateNotebook(projectId, {
      commandId: newCommandId(), change: { action: 'append', markdown: 'Una nuova versione degli Appunti.' },
    });
    await expect(dialog.getByRole('alert')).toContainText(/copia/i);
    await expect(button('Riprova')).toBeDisabled();
    await expect(dialog.getByRole('blockquote')).toHaveText(quote);
    await expect(field).toHaveValue(unsent);
    await page.keyboard.press('Escape');
    await expect(reader).toContainText('Una nuova versione degli Appunti.');
    expect((await notebook()).marks.map((mark) => mark.note)).toEqual([revision]);

    const after = await client.getProject(projectId);
    expect(after.conversation?.entries).toEqual(initial.conversation?.entries);
    expect((await client.getExercise(projectId, exercise.exerciseId)).phase).toBe('awaiting_answer');
    expect(await progress()).toEqual(before);
  } finally { await close(); }
});
