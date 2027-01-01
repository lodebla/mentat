import { expect, test } from './support/audited-test';
import type { Notebook } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { openStudy, startProvider } from './support/fixtb-study';

test('il reset oscura subito la lezione: progetto non disponibile o fonte rimossa, senza perdere la bozza', async ({ page, context }) => {
  test.setTimeout(110_000);
  const text = 'Il rimborso è ammesso solo per ritardi superiori a trenta minuti.';
  const step = {
    passage: 1, support: 'superiori a trenta minuti', explanation: 'Il limite non è compreso.',
    question: 'Un treno arriva con mezz’ora esatta di ritardo. Il viaggiatore può ottenere il denaro? Perché?',
    check: 'Confronta l’uguaglianza con il superamento della soglia.',
  };
  let calls = 0;
  const provider = await startProvider((_, body) => {
    if (!body.includes('submit_lesson')) return;
    calls++;
    return { name: 'submit_lesson', args: { steps: [step] } };
  });
  const resets = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const snapshot = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  try {
    const study = await openStudy(page, provider, { email: 'ritardo@example.test', topic: 'Leggere un contratto' });
    await expect(study.getByText('Va bene.', { exact: true })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const endpoint = `/api/projects/${projectId}`;
    const c = (name: string) => page.getByTestId(`notebook-${name}`);
    const reader = c('reader-text');
    const dialog = c('lesson');
    await page.getByTestId(`study-section-notebook-${projectId}`).click();
    await c('appunti').click(); await c('editor').fill(text); await c('save').click();
    await expect(reader).toContainText(text);
    const peer = await context.newPage();
    await peer.goto(page.url()); await expect(peer.getByTestId('notebook-reader-text')).toContainText(text);
    const { sources } = await (await peer.request.get(`${endpoint}/notebook`)).json() as Notebook;
    const { sourceId, version } = sources[0]!;
    const draft = 'Credo che basti la mezz’ora.';
    const backdrop = () => dialog.evaluate(el => getComputedStyle(el, '::backdrop').backgroundColor);
    for (const [index, reset] of resets.entries()) {
      // Lose the event itself, like I10: the only news this tab receives is the cursor reset.
      let connected = false;
      await page.route(new RegExp(`/api/events\\?.*project=${projectId}`), async route => {
        connected = true;
        await reset.promise;
        const event = { projectId, resync: { v: 1, reason: 'cursor_expired' } };
        await route.fulfill({ contentType: 'text/event-stream', body: `event: project_resync\ndata: ${JSON.stringify(event)}\n\n` });
      }, { times: 1 });
      await page.reload(); await expect(reader).toContainText(text);
      await expect.poll(() => connected).toBe(true);
      await reader.evaluate(el => getSelection()?.selectAllChildren(el));
      await c('reader-lesson').click(); await c('lesson-generate').click(); await c('lesson-try').click();
      await c('lesson-answer').fill(draft);
      const covered = await backdrop();
      expect(covered).toMatch(/^rgb\(/);
      let waiting = false;
      if (index === 0) {
        await page.route(`**${endpoint}?includeArchived=true`, async route => {
          waiting = true;
          await snapshot.promise;
          await route.fulfill({ status: 503, json: { code: 'unavailable' } });
        }, { times: 1 });
      } else {
        await page.route(`**${endpoint}/notebook`, async route => { waiting = true; await refresh.promise; await route.continue(); });
        const res = await peer.request.post(`${endpoint}/commands/update_notebook`, { data: { commandId: newCommandId(), change: { action: 'remove', sourceId, version } } });
        expect(res.ok()).toBe(true);
      }
      await expect(c('lesson-answer')).toHaveValue(draft);
      reset.resolve();
      await expect.poll(() => waiting).toBe(true);
      await expect(dialog.getByRole('alert')).toContainText('Aggiorno il Notebook');
      expect(await backdrop()).toBe(covered);
      await expect(dialog).not.toContainText(text);
      if (index === 0) snapshot.resolve(); else refresh.resolve();
      await expect(dialog.getByRole('alert')).toContainText(index === 0 ? 'ricarica' : 'rimossa');
      await expect(dialog).not.toContainText(step.question); await expect(dialog).toContainText(draft);
      await expect(c('lesson-source-0')).toHaveCount(0);
      await c('lesson-back').click(); await c('lesson-open').click();
      await expect(dialog).toContainText(draft); await expect(dialog).not.toContainText(text);
      await expect(c('lesson-compare')).toHaveCount(0);
    }
    expect(calls).toBe(2);
    await peer.close();
  } finally { for (const reset of resets) reset.resolve(); snapshot.resolve(); refresh.resolve(); await provider.close(); }
});
