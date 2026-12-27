import { createDatabase } from '../../packages/db/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { reloadConversation } from '../../packages/testing/src/browser';
import { recordStudyOutcome } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { seedPassBeforeClock, studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('su telefono rifiuta la perdita di una soglia, recupera il turno e sospende l’aiuto durante una prova senza domanda', async ({ page }) => {
  const source = 'Se il carico supera 1,5 kg, il prezzo raddoppia.';
  const changed = 'Se il carico supera 15 kg, paghi il doppio.';
  const message = 'Se il carico supera 1,5 kg, paghi il doppio.';
  let calls = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (++calls === 1) return explainAnswer(source);
    return { name: 'explain', args: { conceptId: 'a', message: calls <= 4 ? changed : message } };
  });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h11-limits@example.test', topic: 'Costi e spedizioni' });
    await expect(chat.getByText(source, { exact: true })).toBeVisible();
    const { client, projectId, url } = await studyProject(page);
    await page.goto('about:blank');
    for (const id of ['a1', 'a2', 'a3']) await seedPassBeforeClock(projectId, id, 2);
    const project = (await pool.query<{ account_id: string; created_at: Date }>(
      'SELECT account_id, created_at FROM projects WHERE id=$1', [projectId])).rows[0]!;
    for (const offset of [2, 1]) {
      await recordStudyOutcome(pool, projectId, project.account_id, 'a1', new Date(project.created_at.getTime() - offset), 'recall', false);
    }
    await page.setViewportSize({ width: 320, height: 780 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.goto(url);
    const menu = chat.getByRole('button', { name: 'Riformula', exact: true }).last();
    const choose = chat.getByRole('button', { name: 'più semplice', exact: true });
    await menu.click();
    await choose.scrollIntoViewIfNeeded();
    await expect(choose).toBeInViewport({ ratio: 1 });
    await choose.click();
    const retry = chat.getByTestId('tutor-retry-turn');
    await expect(retry).toBeVisible();
    await expect(chat).not.toContainText(changed);
    await reloadConversation(page);
    await retry.click();
    await expect(chat.getByText(message, { exact: true })).toBeVisible();
    await expect(chat.getByText('↻ più semplice', { exact: true })).toHaveCount(1);
    await expect(chat).not.toContainText(changed);
    const original = chat.getByRole('button', { name: 'Vai all’originale' });
    await original.evaluate((button) => button.scrollIntoView({ block: 'center' }));
    await expect(original).toBeInViewport({ ratio: 1 });
    await expect.poll(() => chat.evaluate((element) => document.documentElement.scrollWidth <= innerWidth
      && [...element.querySelectorAll<HTMLElement>('.tutor-entry, .tutor-return, .tutor-composer')].every((part) => {
        const box = part.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && part.scrollWidth <= part.clientWidth;
      }))).toBe(true);
    await original.click();
    await expect(chat.locator('.tutor-entry:focus')).toContainText(source);
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'a' });
    expect((await client.getProject(projectId)).testOut).toMatchObject({ status: 'running', currentExerciseId: null });
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/simplify');
    await expect(chat.getByTestId('tutor-command')).toContainText('Concludi la prova');
    await expect(chat.getByTestId('tutor-send')).toBeDisabled();
    await editor.press('Enter');
    await expect(editor).toHaveValue('/simplify');
    await menu.click();
    await expect(choose).toBeDisabled();
    await expect(choose).toHaveAccessibleDescription(/Concludi la prova/);
    expect(calls).toBe(5);
  } finally { await pool.end(); await provider.close(); }
});
