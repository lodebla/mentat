import { expect, test } from './support/audited-test';
import type { Notebook, NotebookLessonRequest, ProjectSnapshot } from '../../packages/contract/src/index';
import { openStudy, startProvider } from './support/fixtb-study';

const quote = 'La replica propaga anche le cancellazioni alla seconda macchina.';
const other = 'Una copia isolata dal sistema di origine resta disponibile dopo la cancellazione dei dati attivi.';
const first = 'Riavvio la replica.';
const after = 'Replica e copia non sono la stessa cosa.';
const note = 'Prima va provato il ripristino.';
const steps = [
  { passage: 1, support: 'propaga anche le cancellazioni', explanation: 'Due macchine allineate condividono anche gli errori. La seconda non conserva lo stato di ieri.', question: 'Un collega svuota una cartella. Passare al server gemello la farà riapparire? Perché?', check: 'Distingui la perdita del server dalla cancellazione già replicata.' },
  { passage: 2, support: 'copia isolata dal sistema di origine', explanation: 'Se la copia è separata dai dati in uso, non subisce ogni modifica. Il tempo necessario per ripartire non è indicato.', question: 'Una squadra conserva un nastro in cassaforte. Puoi promettere il recupero del file entro le 16? Perché?', check: 'Verifica se la disponibilità dei dati basta per garantire la scadenza.' },
];

test('la lezione segue due fonti e la seconda occorrenza senza convertire la rilettura in un tentativo', async ({ page }) => {
  test.setTimeout(110_000);
  const calls: string[] = [];
  const provider = await startProvider((_, body) => {
    if (!body.includes('submit_lesson')) return;
    calls.push(body);
    return { name: 'submit_lesson', args: { steps } };
  });
  try {
    const study = await openStudy(page, provider, { email: 'lezione@example.test', topic: 'Ripristino dei dati' });
    await expect(study.getByText('Va bene.', { exact: true })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const endpoint = `/api/projects/${projectId}`;
    const project = async (): Promise<ProjectSnapshot> => (await page.request.get(endpoint)).json();
    const c = (name: string) => page.getByTestId(`notebook-${name}`);
    const reader = c('reader-text');
    const dialog = page.getByRole('dialog', { name: 'Lezione breve', exact: true });
    const answer = c('lesson-answer');
    const enter = async (name: string) => { const button = c('lesson-' + name); await expect(button).toBeEnabled(); await button.press('Enter'); };
    const add = async (count: number) => {
      await reader.focus();
      for (let i = 0; i < count; i++) await page.keyboard.press('Alt+ArrowDown');
      await expect(c('reader-lesson')).toBeVisible();
      await page.keyboard.press('Enter');
      await expect(c('reader-highlight')).toBeFocused();
      await page.keyboard.press('End'); await page.keyboard.press('ArrowLeft');
      await expect(c('reader-lesson')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible();
    };
    const launch = page.getByTestId(`study-section-notebook-${projectId}`);
    await launch.click();
    const source = `${quote}\n\n${quote}\n\nAppendice riservata.`;
    await c('appunti').click(); await c('editor').fill(source); await c('save').click();
    await expect(reader).toContainText('Appendice riservata');
    await add(2);
    await expect(dialog.getByRole('blockquote')).toHaveText(quote);
    await enter('back'); await add(2);
    await expect(dialog.getByRole('alert')).toContainText('già scelto');
    await expect(dialog.getByRole('blockquote')).toHaveCount(1);
    await enter('back'); await c('back').click(); await c('add').click();
    const title = 'Ripristino' + '2026'.repeat(28);
    await c('file').setInputFiles({ name: `${title}.md`, mimeType: 'text/markdown', buffer: Buffer.from(other) });
    await c('import-submit').click(); await expect(reader).toContainText(other);
    await add(1);
    await expect(dialog.getByRole('blockquote')).toHaveText([quote, other]);
    await expect(dialog).toContainText('browser-model');
    await expect(dialog).not.toContainText('Appendice riservata');
    const { sources } = await (await page.request.get(`${endpoint}/notebook`)).json() as Notebook;
    // The automatic exercise pool writes its own events after roadmap approval.
    await expect.poll(async () => {
      const preparations = (await project()).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every(p => p.status !== 'pending');
    }, { timeout: 60_000 }).toBe(true);
    const before = await project();
    const sent: NotebookLessonRequest[] = [];
    const writes: string[] = [];
    page.on('request', r => {
      if (r.url().endsWith('/notebook/lesson')) sent.push(r.postDataJSON());
      else if (r.method() === 'POST' && r.url().includes(endpoint)) writes.push(r.url());
    });
    expect(calls).toHaveLength(0);
    await enter('generate');
    await expect(dialog).toContainText(steps[0]!.explanation);
    await expect(dialog.getByRole('blockquote')).toHaveText(quote);
    await expect(dialog.locator('mark')).toHaveText(steps[0]!.support);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('Appendice riservata');
    expect(calls[0]).not.toContain('Va bene.');
    const start = source.lastIndexOf(quote);
    const { sourceId, version } = sources.find(s => s.format === 'appunti')!;
    const copy = sources.find(s => s.format !== 'appunti')!;
    await enter('source-0');
    expect(sent[0]!.passages).toEqual([{ sourceId, version, start, end: start + quote.length }, { sourceId: copy.sourceId, version: copy.version, start: 0, end: other.length }]);
    await expect(page).toHaveURL(new RegExp(`/${sourceId}/${version}/${start}/${start + quote.length}$`));
    await expect(reader).toContainText('Appendice riservata');
    await expect(c('page').locator('.nr-overlay[data-kind="focus"]').first()).toBeVisible();
    await enter('open'); await enter('try');
    await expect(answer).toBeFocused();
    await expect(dialog).toContainText(steps[0]!.question);
    const screen = await c('page').ariaSnapshot();
    for (const hidden of [quote, other, steps[0]!.explanation, steps[0]!.check]) expect(screen).not.toContain(hidden);
    await expect(c('lesson-compare')).toBeDisabled();
    await answer.fill(first); await enter('compare');
    await expect(dialog.getByRole('blockquote')).toHaveText(quote);
    await expect(dialog.locator('mark')).toHaveText(steps[0]!.support);
    await answer.fill(after);
    await enter('source-0'); await enter('open');
    await expect(answer).toHaveValue(after);
    await dialog.getByText('Primo tentativo', { exact: true }).click();
    await expect(dialog.getByText(first, { exact: true })).toBeVisible();
    await enter('next'); await expect(dialog).toContainText(steps[1]!.explanation);
    await expect(c('lesson-source-1')).toContainText(title);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await enter('source-1'); await expect(reader).toHaveText(other);
    await enter('open'); await enter('try'); await expect(answer).toHaveValue('');
    await enter('read'); await expect(dialog.getByRole('blockquote')).toHaveText(other);
    await answer.fill(note); await enter('next');
    const summary = dialog.getByRole('listitem');
    await expect(summary.first()).toContainText(first); await expect(summary.first()).toContainText(after);
    await expect(summary.last()).toContainText('Nessuna risposta prima del confronto.'); await expect(summary.last()).toContainText(note);
    await expect(summary.last()).not.toContainText('Primo tentativo');
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(writes).toEqual([]); expect(sent).toHaveLength(1);
    const finished = await project();
    for (const key of ['conversation', 'focus', 'learning', 'memory', 'exercises', 'coveredTargets', 'studyLevels', 'asOfSeq'] as const) {
      expect(finished[key], key).toEqual(before[key]);
    }
    await page.reload();
    await expect(c('lesson-open')).toHaveText('Lezione breve');
    await enter('open'); await expect(dialog).not.toContainText(first); await expect(dialog).not.toContainText(note);
    await expect(c('lesson-generate')).toHaveCount(0);
    expect(calls).toHaveLength(1);
  } finally { await provider.close(); }
});
