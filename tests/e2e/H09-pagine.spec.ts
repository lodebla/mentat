import { reloadConversation } from '../../packages/testing/src/browser';
import { challengeAnswer, challengeSource } from '../fixtures/challenge';
import { expect, test } from './support/audited-test';
import { artifactAnswer, explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('la rilettura arriva alla prima pagina e una sfida in ritardo non si apre sul tentativo', async ({ page }) => {
  const conclusion = 'Controlla la durata più lunga.';
  const steps = { type: 'steps', steps: [{ text: 'Ordina le durate.' }, { text: conclusion }] };
  let turns = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (++turns === 1) return explainAnswer(challengeSource);
    if (turns === 2) return challengeAnswer;
    if (turns === 27) return artifactAnswer('Due passi per verificare il limite.', steps);
    return explainAnswer(`Durata numero ${turns - 2}.`);
  });
  const release = Promise.withResolvers<void>();
  try {
    const chat = await openStudy(page, provider, { email: 'h09-pagine@example.test', topic: 'Misure e limiti' });
    const origin = chat.getByText(challengeSource, { exact: true });
    // The text shows while it is being written: a command needs the completed message.
    await expect(chat.locator('.tutor-entry[data-author="tutor"]')).toContainText(challengeSource);
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/challenge');
    await editor.press('Enter');
    const launch = chat.locator('button').filter({ hasText: 'Apri la sfida' });
    await expect(launch).toBeVisible();
    for (let n = 1; n <= 25; n++) {
      await editor.fill(`Durata ${n}`);
      await editor.press('Enter');
      await expect(chat.locator('.tutor-entry[data-author="tutor"]').last()).toContainText(n === 25 ? 'Due passi' : `Durata numero ${n}.`);
    }
    await reloadConversation(page);
    await expect(origin).toHaveCount(0);
    await editor.fill('/recall');
    await editor.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Richiamo a memoria' });
    const attempt = 'La media non dà un limite.';
    await dialog.getByLabel('Cosa ricordi?').fill(attempt);
    await dialog.getByRole('button', { name: 'Fissa il tentativo' }).click();
    const note = dialog.getByLabel('Cosa vuoi correggere o verificare?');
    await note.fill('Quale durata devo controllare?');
    await dialog.getByRole('button', { name: 'Rileggi la chat' }).click();
    const stepsView = chat.getByRole('figure', { name: 'Spiegazione a passi' });
    await expect(stepsView.getByRole('button', { name: 'Avanti' })).toBeDisabled();
    await stepsView.getByText('Descrizione testuale').click();
    await expect(stepsView.getByText(conclusion, { exact: false })).toBeVisible();
    await chat.getByRole('button', { name: 'Mostra messaggi precedenti' }).click();
    await expect(origin).toBeVisible();
    await expect(launch).toBeDisabled();
    await chat.getByRole('button', { name: 'Torna al confronto' }).press('Escape');
    await expect(note).toHaveValue('Quale durata devo controllare?');
    await expect(dialog.getByTestId('recall-first')).toHaveText(attempt);
    await note.press('Escape');
    await expect(editor).toBeFocused();

    await page.route(/\/conversation\?/, async (route) => {
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await launch.click();
    await expect(launch).toHaveAttribute('aria-busy', 'true');
    await editor.fill('/recall');
    await editor.press('Enter');
    await expect(dialog).toBeVisible();
    release.resolve();
    await expect(launch).toHaveAttribute('aria-busy', 'false');
    const guide = page.getByRole('dialog', { name: 'Sfida senza voto' });
    await expect(guide).toHaveCount(0);
    await expect(dialog.getByLabel('Cosa ricordi?')).toBeFocused();
    await dialog.getByRole('button', { name: 'Non ricordo', exact: true }).click();
    await dialog.getByRole('button', { name: 'Rileggi la chat' }).click();
    await chat.getByRole('region', { name: 'Messaggi da rileggere' }).press('Escape');
    await expect(dialog).toContainText('Non ricordavo');
    await note.press('Escape');
    await launch.click();
    await expect(guide).toBeVisible();
    await expect(guide).not.toContainText(challengeAnswer.args.example.solution);
  } finally {
    release.resolve();
    await provider.close();
  }
});
