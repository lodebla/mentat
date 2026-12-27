import { EXERCISE_REQUEST_MESSAGE, type ProjectSnapshot } from '../../packages/contract/src/index';
import { createDatabase } from '../../packages/db/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { admit, teach } from '../fixtures/adaptive';
import { contrastAnswer } from '../fixtures/contrast';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('la rete non perde la previsione e una prova sospende il confronto nelle due schede', async ({ page }) => {
  const { rule } = contrastAnswer.args.example;
  const question = 'Che cosa deve succedere prima della lettura?';
  const turns = [teach('Due copie dello stesso dato.'),
    { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'free_text' } } },
    contrastAnswer, contrastAnswer,
    { name: 'exercise', args: { conceptId: 'a', knowledgeTarget: 'a1', intent: 'Verificare', presentation: { message: 'Prova sul ritardo.' } } },
    explainAnswer('Ripartiamo dalla replica.')];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  const db = createDatabase(process.env.DATABASE_URL!).pool;
  try {
    const chat = await openStudy(page, provider, { email: 'h06-rete@example.test', topic: 'Replica di dati' });
    await expect(chat.getByRole('paragraph').filter({ hasText: 'Due copie dello stesso dato.' })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    await admit(db, projectId, 'a1');
    const endpoint = `/api/projects/${projectId}`;
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('Ho capito la replica.');
    await editor.press('Enter');
    await expect(chat.getByRole('paragraph').filter({ hasText: question })).toBeVisible();
    await editor.fill('/contrast\nritardo');
    await expect(chat.getByTestId('tutor-send')).toBeDisabled();
    await expect(chat.getByTestId('tutor-command')).toContainText('su una riga');
    await editor.press('Enter');
    await expect(editor).toHaveValue('/contrast\nritardo');
    await chat.getByTestId('tutor-command-cancel').click();
    await expect(editor).toHaveValue('ritardo');
    const begin = page.waitForRequest((request) => request.url().endsWith('/commands/rephrase_tutor_entry'));
    await editor.fill('/contrast ritardo');
    await editor.press('Enter');
    const { sessionId, expectedActivationVersion, topic } = (await begin).postDataJSON();
    expect(topic).toBe('ritardo');
    const open = { name: 'Confronta i casi', exact: true };
    await chat.getByRole('button', open).click();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', open).click();
    const dialogs = [page, other].map((tab) => tab.getByRole('dialog', { name: 'Confronto fra casi' }));
    const first = dialogs[0]!;
    const memo = 'Non dirmelo. Credo che conti la ricezione.';
    await first.getByRole('textbox').fill(memo);
    const attempts: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/commands/reveal_example')) attempts.push(request.postDataJSON().commandId);
    });
    const reveal = '**/commands/reveal_example';
    await page.route(reveal, (route) => route.abort('failed'), { times: 1 });
    await first.getByRole('button', { name: 'Mostra la regola' }).click();
    const retry = first.getByRole('button', { name: 'Riprova' });
    await expect(retry).toBeFocused();
    await expect(first.getByRole('textbox')).toHaveValue(memo);
    for (const dialog of dialogs) await expect(dialog).not.toContainText(rule);
    const delivery = Promise.withResolvers<number>();
    await page.route(reveal, async (route) => {
      const response = await route.fetch();
      await route.abort('failed');
      delivery.resolve(response.status());
    }, { times: 1 });
    await retry.press('Enter');
    expect(await delivery.promise).toBe(200);
    expect(attempts).toEqual([expect.any(String), attempts[0]]);
    for (const dialog of dialogs) await expect(dialog).toContainText(rule);
    await expect(first).toContainText(memo);
    await expect(dialogs[1]!).not.toContainText(memo);
    for (const dialog of dialogs) await dialog.getByRole('button', { name: 'Torna alla chat' }).click();
    await editor.fill('/contrast');
    await editor.press('Enter');
    for (const tab of [page, other]) await tab.getByRole('button', open).click();
    await expect(first.getByRole('textbox')).toHaveValue('');
    const data = { commandId: newCommandId(), sessionId, expectedActivationVersion, text: EXERCISE_REQUEST_MESSAGE };
    expect((await page.request.post(`${endpoint}/commands/send_tutor_message`, { data })).ok()).toBe(true);
    for (const tab of [page, other]) {
      await expect(tab.getByTestId('exercise-panel')).toBeVisible();
      await expect(tab.getByRole('dialog', { name: 'Confronto fra casi' })).toHaveCount(0);
      await expect(tab.getByRole('button', open)).toHaveCount(0);
      await expect(tab.getByRole('button', { name: 'Rivedi il confronto' })).toHaveCount(0);
    }
    const snapshot: ProjectSnapshot = await (await page.request.get(endpoint)).json();
    expect(snapshot.conversation!.entries.filter((e) => e.example).map((e) => e.example?.phase)).toEqual(['compared', 'contrast']);
    expect(JSON.stringify(snapshot)).not.toContain(memo);
    await other.close();
    const panel = page.getByTestId('exercise-panel');
    await panel.getByLabel('Sei', { exact: true }).check();
    await panel.getByRole('button', { name: 'Invia', exact: true }).click();
    await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    const resumed = chat.getByRole('region', { name: 'Domanda da riprendere' });
    await expect(resumed).toContainText(question);
    await resumed.getByRole('button', { name: 'Rispondi' }).click();
    await expect(chat.getByLabel('Domanda a cui rispondi')).toContainText(question);
  } finally { await db.end(); await provider.close(); }
});
