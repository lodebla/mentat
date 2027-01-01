import { test, expect } from './support/audited-test';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';
import { createDatabase } from '../../packages/db/src/index';
import { artifactAnswer, openStudy, startProvider, type ProviderAnswer } from './support/fixtb-study';

test('una previsione ripresa in un’altra chat riparte senza la vecchia scelta e lascia quella chat com’era', async ({ page }) => {
  test.setTimeout(120_000);
  const question = 'Quale valore legge la replica?';
  const result = 'Legge ancora il valore precedente.';
  const options = ['Il nuovo', 'Il precedente'];
  let answer: ProviderAnswer = artifactAnswer('Prima di applicare il log.', { type: 'predict', question, options, reveal: { text: result } });
  const provider = await startProvider((kind) => kind === 'tutor' ? answer : undefined);
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'percorso-previsione@example.test', topic: 'Repliche' });
    const confirm = chat.getByRole('button', { name: 'Conferma la previsione' });
    const outcome = chat.getByRole('region', { name: 'Risultato' });
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    await expect(chat.getByText(/^Ripasso:/)).toHaveCount(0);
    await chat.getByRole('radio', { name: options[0]! }).check();
    await confirm.click();
    await expect(outcome).toContainText(result);

    const block = (await pool.query("SELECT id, session_id FROM tutor_blocks WHERE type='predict'")).rows[0];
    answer = artifactAnswer('Riprendiamo la previsione.', { artifactId: block.id, version: 1 });
    await openOnlyProject(page);
    await openTab(page, 'Sessioni');
    await page.getByRole('button', { name: /Nuova chat su .*Alfa/ }).click();
    await expect(chat.getByText('Riprendiamo la previsione.', { exact: true })).toBeVisible();
    await expect(chat.getByText(/^Ripasso:/)).toBeVisible();
    for (const name of options) await expect(chat.getByRole('radio', { name })).not.toBeChecked();
    await expect(chat.getByText(result)).toHaveCount(0);
    await chat.getByRole('radio', { name: options[1]! }).check();
    await confirm.click();
    await expect(outcome).toContainText(result);
    await page.reload();
    await expect(chat.getByRole('radio', { name: options[1]! })).toBeChecked();

    expect((await pool.query("SELECT presentation_session_id=$2 AS first, value->>'choice' AS choice FROM artifact_events WHERE artifact_id=$1 AND kind='prediction_chosen' ORDER BY version", [block.id, block.session_id])).rows)
      .toEqual([{ first: true, choice: '1' }, { first: false, choice: '2' }]);
  } finally { await pool.end(); await provider.close(); }
});
