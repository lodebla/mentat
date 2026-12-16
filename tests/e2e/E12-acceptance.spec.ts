// Acceptance tests written by the orchestrator BEFORE the implementation of E12.
// Browser only, built on the E05 browser flow. The implementer may adapt names/fixtures (logging every change);
// the behaviour asserted below must not change.
import { expect, test } from './support/audited-test';
import { administered } from './support/e12-administered';

test('keyboard: Enter prepares without saving, Esc returns intact, the second Enter sends; focus moves to the difficulty group', async ({ page }) => {
  const { client, projectId, close } = await administered(page, 'e12-keys@example.test');
  try {
    const panel = page.getByTestId('exercise-panel');
    const exerciseId = (await client.getProject(projectId)).exercises![0]!.exerciseId;
    const option = panel.getByLabel('LEFT JOIN', { exact: true });
    // Without an answer Enter has no effect.
    await option.focus();
    await page.keyboard.press('Enter');
    await expect(panel.getByText('Pronta: premi Invio per inviare · Esc per modificare')).toHaveCount(0);
    await page.keyboard.press('Space');
    await expect(option).toBeChecked();
    await page.keyboard.press('Enter');
    await expect(panel.getByText('Pronta: premi Invio per inviare · Esc per modificare')).toBeVisible();
    // Prepared is not saved on the server.
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    await page.keyboard.press('Escape');
    await expect(panel.getByText('Pronta: premi Invio per inviare · Esc per modificare')).toHaveCount(0);
    await expect(option).toBeChecked();
    await option.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(panel.getByText('Quanto ti è sembrato difficile?')).toBeVisible();
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).not.toBe('awaiting_answer');
    // Focus goes to the difficulty group; every control has an accessible name and a test id.
    await expect(panel.getByRole('group', { name: /difficile/i })).toBeFocused();
    for (const button of await panel.getByRole('button').all()) {
      await expect(button).toHaveAttribute('data-testid', /.+/);
      expect((await button.getAttribute('aria-label')) ?? (await button.innerText())).not.toBe('');
    }
  } finally { await close(); }
});
