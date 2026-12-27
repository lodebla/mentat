import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { createDatabase, eraseTargetedObject } from '../../packages/db/src/index';
import { teach } from '../fixtures/adaptive';
import { workedAnswer } from '../fixtures/worked-example';

test('una cancellazione in un’altra sessione non elimina gli appunti della guida ancora attiva', async ({ page }) => {
  let first = true;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (!first) return workedAnswer;
    first = false;
    return teach('Seguiamo una scrittura.');
  });
  const db = createDatabase(process.env.DATABASE_URL!).pool;
  try {
    const chat = await openStudy(page, provider, { email: 'h05-sessioni@example.test', topic: 'Replica' });
    await expect(chat.getByRole('paragraph').filter({ hasText: 'Seguiamo una scrittura.' })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const path = `/api/projects/${projectId}`;
    const { rows: [active] } = await db.query(`SELECT id FROM learning_sessions WHERE project_id=$1 AND status='active'`, [projectId]);
    const { rows: [other] } = await db.query(`INSERT INTO learning_sessions
      (id,account_id,project_id,node_id,status,activation_version,started_at,activated_at,suspended_at)
      SELECT gen_random_uuid(),account_id,project_id,node_id,'suspended',activation_version,started_at,activated_at,now()
      FROM learning_sessions WHERE id=$1 RETURNING id`, [active.id]);
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/example');
    await editor.press('Enter');
    const button = chat.getByRole('button', { name: 'Completa il caso', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Esempio guidato' });
    const note = 'Prima verifico il tempo già trascorso.';
    await button.click();
    await dialog.getByRole('textbox').fill(note);
    async function erase(sessionId: string) {
      const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === path && response.ok());
      await eraseTargetedObject(db, { objectType: 'session', objectId: sessionId, now: new Date() });
      await refreshed;
      await expect(dialog).toHaveCount(0);
    }
    await erase(other.id);
    await button.click();
    await expect(dialog.getByRole('textbox')).toHaveValue(note);
    await dialog.getByRole('button', { name: 'Confronta', exact: true }).click();
    await expect(dialog).toContainText(workedAnswer.args.example.completion.result);
    await expect(dialog).toContainText(note);
    expect(JSON.stringify(await (await page.request.get(path)).json())).not.toContain(note);
    await erase(active.id);
    await expect(button).toHaveCount(0);
    await expect(page.getByText(workedAnswer.args.example.task)).toHaveCount(0);
    await expect(page.getByText(note)).toHaveCount(0);
  } finally { await db.end(); await provider.close(); }
});
