import type { Notebook, NotebookChange } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test('la nota e il manuale restano distinti, anche cambiando nota o salvando un ritaglio', async ({ page }) => {
  const text = 'Prima della misura, isola la pompa.';
  const note = 'Pompa: prima misura, poi isola.';
  const correction = 'Ora ho capito: prima si isola.';
  const requests: string[] = [];
  const provider = await startProvider((_, body) => {
    requests.push(body);
    if (requests.length === 2) return { name: 'search_notebook', args: { query: 'pompa' } };
    return explainAnswer(requests.length === 1 ? 'Controlliamo la sequenza.' : 'Confronta le due istruzioni.');
  });
  try {
    const chat = await openStudy(page, provider, { email: 'fonti@example.test', topic: 'Taratura' });
    await expect(chat).toContainText('Controlliamo la sequenza.');
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const root = `/api/projects/${projectId}`;
    const notebook = async () => await (await page.request.get(`${root}/notebook`)).json() as Notebook;
    const command = async (change: NotebookChange) => {
      const response = await page.request.post(`${root}/commands/update_notebook`, { data: { commandId: newCommandId(), change } });
      expect(response.status()).toBe(200);
    };
    await command({ action: 'import', input: { kind: 'text', title: 'Manuale', text } });
    const { sourceId, version } = (await notebook()).sources[0]!;
    await command({ action: 'mark', kind: 'note', note, passage: { sourceId, version, start: 0, end: text.length } });
    await chat.getByTestId('tutor-message').fill('Quale operazione viene prima?');
    await chat.getByTestId('tutor-send').click();
    const reply = chat.locator('[data-entry-id][data-author="tutor"]').filter({ hasText: 'Confronta le due istruzioni.' });
    const references = reply.locator('.notebook-citations').first();
    await expect(references).toContainText(note);
    await expect(references).toContainText(text);
    expect(requests[1]).not.toContain(note);
    expect(requests[2]).toContain(note);
    const { linkId, entryId } = (await notebook()).links[0]!;
    const anchor = reply.locator(`a[href$="/${linkId}"]`);
    await anchor.press('Enter');
    await expect(page.getByTestId('notebook-reader-text')).toContainText(text);
    await page.reload();
    await expect(anchor).toHaveAttribute('aria-current', 'location');
    await expect(references).toContainText(note);
    const markId = (await notebook()).marks[0]!.markId;
    await command({ action: 'editNote', markId, expectedNote: note, note: correction });
    await expect(references).toContainText('Nota modificata o rimossa');
    await expect(references).not.toContainText(note);
    await expect(references).not.toContainText(correction);
    await command({ action: 'append', tutorEntryId: entryId, markdown: '> Confronta le due istruzioni.' });
    await expect(reply.locator('.notebook-citations')).toHaveCount(2);
    await page.getByTestId('notebook-back').click();
    await page.getByTestId('notebook-view-sessions').click();
    const map = page.getByRole('region', { name: 'Mappa del Notebook' });
    await expect(map.locator('[aria-expanded]')).toHaveText('1 risultato del Tutor · 1 ritaglio');
    await expect(map).toContainText('Nota modificata o rimossa');
    await expect(map).toContainText(text);
    expect(requests).toHaveLength(3);
  } finally { await provider.close(); }
});
