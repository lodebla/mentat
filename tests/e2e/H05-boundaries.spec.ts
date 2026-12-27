import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { EXERCISE_REQUEST_MESSAGE, type ProjectSnapshot } from '../../packages/contract/src/index';
import { createDatabase } from '../../packages/db/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { admit, teach } from '../fixtures/adaptive';
import { workedAnswer } from '../fixtures/worked-example';

test('una ricevuta persa non azzera il confronto e una prova chiude la guida in entrambe le schede', async ({ page }) => {
  const { completion, independent } = workedAnswer.args.example;
  let turns = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (++turns === 1) return teach('Contiamo i secondi.');
    if (turns === 2) return workedAnswer;
    return { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Prova sul ritardo.' } } };
  });
  const db = createDatabase(process.env.DATABASE_URL!).pool;
  try {
    const chat = await openStudy(page, provider, { email: 'h05-schede@example.test', topic: 'Replica' });
    await expect(chat.getByText('Contiamo i secondi.')).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    await admit(db, projectId, 'a1');
    const endpoint = `/api/projects/${projectId}`;
    const editor = chat.getByLabel('Messaggio al Tutor');
    const sending = page.waitForRequest((request) => request.url().endsWith('/commands/rephrase_tutor_entry'));
    await editor.fill('/example');
    await editor.press('Enter');
    const { sessionId, expectedActivationVersion } = (await sending).postDataJSON();
    const open = { name: 'Completa il caso', exact: true };
    await chat.getByRole('button', open).click();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', open).click();
    const dialogs = [page, other].map((tab) => tab.getByRole('dialog', { name: 'Esempio guidato' }));
    const first = dialogs[0]!;
    const delivery = Promise.withResolvers<number>();
    await page.route('**/commands/reveal_example', async (route) => {
      const response = await route.fetch();
      await route.abort('failed');
      delivery.resolve(response.status());
    }, { times: 1 });
    await first.getByRole('button', { name: 'Mostra il passaggio', exact: true }).click();
    expect(await delivery.promise).toBe(200);
    for (const dialog of dialogs) {
      await expect(dialog).toContainText(completion.result);
      await dialog.getByRole('button', { name: 'Prova con altri dati' }).click();
      await expect(dialog.getByText(independent.given, { exact: true })).toBeVisible();
      await expect(dialog).not.toContainText(independent.result);
    }
    await first.getByRole('textbox').fill('Non dirmelo');
    await first.getByRole('textbox').press('Enter');
    await expect(first.getByRole('button', { name: 'Confronta', exact: false })).toBeEnabled();
    await expect(first).not.toContainText(independent.result);
    const data = { commandId: newCommandId(), sessionId, expectedActivationVersion, text: EXERCISE_REQUEST_MESSAGE };
    expect((await page.request.post(`${endpoint}/commands/send_tutor_message`, { data })).ok()).toBe(true);
    for (const tab of [page, other]) {
      await expect(tab.getByTestId('exercise-panel')).toBeVisible();
      await expect(tab.getByRole('dialog', { name: 'Esempio guidato' })).toHaveCount(0);
      await expect(tab.getByRole('button', { name: /^Riprendi l’esempio$/ })).toHaveCount(0);
    }
    const snapshot: ProjectSnapshot = await (await page.request.get(endpoint)).json();
    expect(snapshot.conversation!.entries.find((entry) => entry.example)?.example?.phase).toBe('practice');
    expect(JSON.stringify(snapshot)).not.toContain(independent.result);
    expect(JSON.stringify(snapshot)).not.toContain('Non dirmelo');
    expect(turns).toBe(3);
    await other.close();
  } finally { await db.end(); await provider.close(); }
});
