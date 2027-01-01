import { expect, test } from './support/audited-test';
import type { Notebook } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { openStudy, startProvider } from './support/fixtb-study';

const quote = 'La sala è riservata ai soci del circolo che hanno già prenotato.';
const step = {
  passage: 1, support: 'ai soci del circolo che hanno già prenotato', explanation: 'Non basta essere iscritti. Occorre anche riservare un posto in anticipo.',
  question: 'Lina ha una tessera ma arriva senza avvisare. Può usare la sala? Perché?', check: 'Individua entrambe le condizioni per entrare.',
};

test.use({ hasTouch: true });
test('sul telefono posso rifiutare una copia, correggere dopo Esc e recuperare il testo se la fonte cambia', async ({ page, context }) => {
  test.setTimeout(110_000);
  let calls = 0;
  const provider = await startProvider((_, body) => {
    if (!body.includes('submit_lesson')) return;
    calls++;
    return { name: 'submit_lesson', args: { steps: [calls === 1 ? { ...step, question: `${quote} Come mai?` } : step] } };
  });
  try {
    const study = await openStudy(page, provider, { email: 'lettura@example.test', topic: 'Usare la sala' });
    await expect(study.getByText('Va bene.', { exact: true })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const c = (name: string) => page.getByTestId(`notebook-${name}`);
    const reader = c('reader-text');
    const dialog = c('lesson');
    const answer = c('lesson-answer');
    const original = 'Lina entra comunque.';
    const edited = 'Deve anche prenotare.';
    await page.getByTestId(`study-section-notebook-${projectId}`).tap();
    await c('appunti').tap(); await c('editor').fill(quote); await c('save').tap();
    await expect(reader).toContainText(quote);
    await page.setViewportSize({ width: 320, height: 568 }); await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await reader.evaluate(node => getSelection()?.selectAllChildren(node));
    await expect(c('reader-lesson')).toBeInViewport({ ratio: 1 }); await c('reader-lesson').tap();
    await expect(dialog.getByRole('blockquote')).toHaveText(quote);
    await c('lesson-generate').tap();
    await expect(dialog.getByRole('alert')).toContainText('non supera i controlli');
    await expect(dialog).not.toContainText(step.explanation);
    expect(calls).toBe(1);
    await c('lesson-generate').tap(); await c('lesson-try').tap();
    await expect(answer).toBeFocused();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await answer.fill(original); await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await c('lesson-open').tap();
    await expect(dialog.getByRole('blockquote')).toHaveText(quote);
    await answer.fill(edited);
    const endpoint = `/api/projects/${projectId}`;
    const tab = await context.newPage();
    await tab.goto(page.url()); await expect(tab.getByTestId('notebook-reader-text')).toContainText(quote);
    const { sources } = await (await tab.request.get(`${endpoint}/notebook`)).json() as Notebook;
    const { version, sourceId } = sources[0]!;
    const res = await tab.request.post(`${endpoint}/commands/update_notebook`, { data: { commandId: newCommandId(), change: { action: 'remove', sourceId, version } } });
    expect(res.ok()).toBe(true);
    await expect(dialog.getByRole('alert')).toContainText('rimossa');
    await expect(dialog).not.toContainText(quote); await expect(dialog).not.toContainText(step.question);
    await expect(dialog).toContainText(original); await expect(dialog).toContainText(edited);
    await expect(c('lesson-next')).toHaveCount(0); await expect(c('lesson-source-0')).toHaveCount(0);
    await c('lesson-back').tap(); await c('lesson-open').tap(); await expect(dialog).toContainText(edited);
    await c('lesson-discard').tap(); await expect(c('lesson-confirm')).toBeVisible();
    await page.keyboard.press('Escape'); await expect(dialog).toContainText(edited);
    await c('lesson-discard').tap(); await c('lesson-confirm').tap();
    await expect(dialog).toHaveCount(0); expect(calls).toBe(2);
    await tab.close();
  } finally { await provider.close(); }
});
