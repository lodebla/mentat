import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { createDatabase } from '../../packages/db/src/index';
import { teach } from '../fixtures/adaptive';
import { workedAnswer } from '../fixtures/worked-example';

test('dopo un cambio di versione si può riprendere da tastiera senza perdere l’appunto della chat attiva', async ({ page }) => {
  let first = true;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (!first) return workedAnswer;
    first = false;
    return teach('Seguiamo una scrittura.');
  });
  const db = createDatabase(process.env.DATABASE_URL!).pool;
  try {
    const chat = await openStudy(page, provider, { email: 'h05-ripresa@example.test', topic: 'Replica' });
    // «Riformula» appears on the delivered entry. The streamed text comes first, when a command is still refused.
    await expect(chat.getByRole('button', { name: 'Riformula' })).toBeVisible();
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/example');
    await editor.press('Enter');
    const button = chat.getByRole('button', { name: 'Completa il caso', exact: true });
    await button.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Esempio guidato' });
    const note = 'Prima di concludere controllo i secondi trascorsi.';
    await dialog.getByRole('textbox').fill(note);
    const request = dialog.getByRole('button', { name: 'Confronta', exact: true });
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    await db.query('UPDATE projects SET activation_version=activation_version+1 WHERE id=$1', [projectId]);
    const refused = page.waitForResponse((response) => response.url().endsWith('/commands/reveal_example'));
    await request.click();
    expect((await refused).status()).toBe(409);
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect.soft(dialog.getByRole('alert')).not.toContainText('dopo la prova', { timeout: 1000 });
    await dialog.getByRole('button', { name: 'Torna alla chat' }).press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect.soft(button).toBeFocused({ timeout: 2000 });
    await button.click();
    await expect(request).toBeEnabled({ timeout: 3000 });
    await expect(dialog.getByRole('textbox')).toHaveValue(note);
    await request.click();
    await expect(dialog).toContainText(workedAnswer.args.example.completion.result);
    await expect(dialog).toContainText(note);
  } finally { await db.end(); await provider.close(); }
});
