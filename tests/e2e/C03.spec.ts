import { doublePlan } from '../fixtures/coding';
import { test, expect } from './support/audited-test';
import { artifactAnswer, explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test('la domanda resta sulla selezione originale anche se si guarda altro codice prima dell’anteprima', async ({ page }) => {
  const plan = structuredClone(doublePlan);
  const line = 'module.exports = n => 2 * n;';
  plan.files[0]!.content = `// prima\r\n${line}\r\n// dopo`;
  plan.files.push({ path: 'altro.js', content: 'console.log("altra stampa");' });
  const calls: string[] = [];
  const provider = await startProvider((_kind, body) => {
    calls.push(body);
    return calls.length === 1 ? artifactAnswer('Prova.', plan) : explainAnswer('Osserva il prodotto.');
  });
  try {
    const chat = await openStudy(page, provider, { email: 'selezione@example.test', topic: 'JavaScript' });
    const field = chat.getByLabel('Messaggio al Tutor');
    await field.fill('Nota precedente.');
    await chat.getByTestId('open-code').click();
    const dialog = page.getByRole('dialog', { name: 'Esercizio di codice' });
    const get = (name: string) => dialog.getByTestId(`code-editor-${name}`);
    const source = get('source');
    const draft = dialog.getByLabel('Bozza per il Tutor');
    const terminal = get('terminal-input');
    await terminal.fill('run altro.js');
    await terminal.press('Enter');
    await expect(get('log')).toContainText('altra stampa');
    await source.press('Control+Home');
    await source.press('ArrowDown');
    await source.press('Shift+ArrowDown');
    await get('ask').click();
    await get('ask-question').fill('Perché il prodotto conserva il segno?');
    await get('file-altro.js').click();
    await get('ask-submit').click();
    await expect(draft).toHaveValue(/main\.js \(righe 2–2\)/);
    expect((await draft.inputValue()).split('--- inizio codice ---\n')[1]).toBe(`${line}\n\n--- fine codice ---`);
    await expect(draft).not.toHaveValue(/prima|dopo|altra stampa|altro\.js/);
    const edited = (await draft.inputValue()).replace('prodotto', 'prodotto per due');
    await draft.fill(edited);
    // A platform close must not strand the draft or transfer it to the conversation.
    await dialog.evaluate((panel: HTMLDialogElement) => panel.close());
    await expect(draft).toBeVisible();
    await expect(draft).toHaveValue(edited);
    await expect(field).toHaveValue('Nota precedente.');
    await dialog.getByTestId('code-transfer').click();
    await expect(field).toHaveValue(`Nota precedente.\n\n${edited}`);
    await expect(field).toBeFocused();
    expect(calls).toHaveLength(1);
    await chat.getByTestId('tutor-send').click();
    await expect(chat.getByText('Osserva il prodotto.')).toBeVisible();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('prodotto per due');

    // A later edit invalidates both attachments, but not the learner's question.
    await chat.getByTestId('open-code').click();
    await source.press('Control+Home');
    await source.press('Shift+End');
    await get('ask').click();
    const question = 'Perché cambia il risultato?';
    await get('ask-question').fill(question);
    await source.fill('module.exports = n => n * 2;\n// RIGA-RISERVATA');
    await expect(get('ask-submit')).toBeDisabled();
    await get('ask-refresh').click();
    await expect(get('ask-question')).toHaveValue(question);
    await expect(get('ask-code')).not.toBeChecked();
    await source.press('Control+Home');
    await source.press('Shift+End');
    await get('ask-refresh').click();
    await get('ask-submit').click();
    await expect(draft).toHaveValue(/modifiche locali.*versione 0/);
    await expect(draft).toHaveValue(/n => n \* 2/);
    await expect(draft).not.toHaveValue(/RIGA-RISERVATA/);
    await page.keyboard.press('Escape');
    await expect(source).toHaveValue(/RIGA-RISERVATA/);
  } finally { await provider.close(); }
});
