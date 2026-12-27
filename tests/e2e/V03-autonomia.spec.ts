import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

const recallText = 'La regola vale solo se leggo dalla copia primaria.';
const caseText = 'Scelgo la copia primaria, perché il dato cambia subito.';
const question = (n: number) => `Domanda ${n}: che cosa noti?`;

test('due tentativi indipendenti danno una conferma personale; copia, confronto già fatto e pratica no', async ({ page }) => {
  let asked = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    const text = question(++asked);
    return { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: text }, question: text, response: { kind: 'free_text' } } };
  }, { secondNode: true });
  try {
    const chat = await openStudy(page, provider, { email: 'v03-autonomia@example.test', topic: 'Lettura dalle repliche' });
    await expect(chat.getByRole('paragraph').filter({ hasText: question(1) })).toBeVisible();
    const input = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Verifica privata' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const start = button('Conferma e inizia');
    const review = button('Termina e rivedi');
    const pairCase = button('Prova anche un caso');
    const pairRecall = button('Prova anche a memoria');
    const first = dialog.getByLabel('Il tuo primo tentativo');
    const second = dialog.getByLabel('Il tuo secondo tentativo');
    const outcome = dialog.getByRole('status');
    const criterion = (name: RegExp) => dialog.getByRole('group', { name });
    const recall = criterion(/a memoria coincide con la fonte/);
    const application = criterion(/Hai applicato la regola/);
    const alone = criterion(/Era un caso nuovo/);
    const pick = (group: typeof recall, name: 'Sì' | 'No' | 'Non so') => group.getByRole('radio', { name, exact: true }).check();
    let verifying = false;
    const writes: string[] = [];
    page.on('request', (r) => { if (verifying && r.method() === 'POST' && r.url().includes('/commands/')) writes.push(new URL(r.url()).pathname); });
    const open = async (topic: string) => {
      verifying = true;
      await input.fill(`/verify ${topic}`);
      await expect(chat.getByTestId('tutor-send')).toBeEnabled();
      await input.press('Enter');
      await expect(start).toBeVisible();
    };
    const backToChat = async () => {
      await button('Torna alla chat').click();
      await expect(input).toBeFocused();
      verifying = false;
    };
    const nextTurn = async (n: number) => {
      await input.fill('Ci penso ancora.');
      await expect(chat.getByTestId('tutor-send')).toBeEnabled();
      await input.press('Enter');
      await expect(chat.getByRole('paragraph').filter({ hasText: question(n) })).toBeVisible();
    };

    await open('Alfa');
    await expect(dialog.getByRole('radio', { name: 'Ricordarlo' })).toBeChecked();
    await start.click();
    await expect(first).toBeFocused();
    await expect(pairCase).toHaveCount(0);
    await first.fill(recallText);
    await expect(review).toBeVisible();
    await expect(pairCase).toBeVisible();
    await pairCase.click();
    await expect(second).toBeFocused();
    await expect(second).toHaveValue('');
    await expect(dialog).toContainText('Secondo tentativo. Il primo testo resta nascosto');
    await expect(dialog).toContainText('una nuova sede');
    expect(await page.content()).not.toContain(recallText);
    for (const name of ['Prova anche un caso', 'Prova anche a memoria', 'Mi blocco, cambia domanda', 'Prova a insegnarlo']) await expect(button(name)).toHaveCount(0);
    await expect(dialog.getByText('Risposte precedenti')).toHaveCount(0);
    await second.fill(caseText);
    await review.click();
    await expect(dialog.getByText(recallText, { exact: true })).toBeVisible();
    await expect(dialog.getByText(caseText, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/senza consultare gli appunti/)).toHaveCount(1);
    await expect(dialog.getByText(/una nuova sede/)).toHaveCount(1);
    await expect(dialog.getByRole('textbox')).toHaveCount(0);
    await expect(dialog).toContainText('Mentat non corregge i testi');
    await expect(dialog.getByRole('radio', { name: 'Sì', exact: true })).toHaveCount(3);
    for (const group of [recall, application, alone]) await expect(group.getByRole('radio', { name: 'Non so' })).toBeChecked();
    await expect(outcome).toHaveText(/^Non misurato/);
    const yesByKeyboard = async (group: typeof recall) => {
      await page.keyboard.press('Tab');
      await expect(group.getByRole('radio', { name: 'Non so' })).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      const yes = group.getByRole('radio', { name: 'Sì', exact: true });
      await expect(yes).toBeChecked();
      await expect(yes).toBeFocused();
      await expect(yes).toBeInViewport();
    };
    await yesByKeyboard(recall);
    await expect(outcome).toHaveText(/^Provvisorio.*richiamo.*metà delle risorse/);
    await yesByKeyboard(application);
    await expect(outcome).toHaveText(/^Provvisorio.*senza aiuti/);
    await yesByKeyboard(alone);
    await expect(outcome).toHaveText(/^Confermato da te · 4\/5/);
    await expect(outcome).toBeInViewport({ ratio: 0.99 });
    await pick(alone, 'Non so');
    await expect(outcome).toHaveText(/^Provvisorio.*senza aiuti/);
    await expect(outcome).toBeInViewport({ ratio: 0.99 });
    await pick(application, 'No');
    await expect(outcome).toContainText('Con metà delle risorse');
    await pick(application, 'Sì');
    await pick(alone, 'Sì');
    await expect(outcome).toHaveText(/^Confermato da te · 4\/5/);
    const stored = await page.evaluate(() => Object.entries(sessionStorage).filter(([key]) => key.startsWith('mentat:verify:')));
    expect(stored).toHaveLength(1);
    expect(stored[0]![1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(stored)).not.toMatch(/copia primaria|Alfa|Conferma/);
    await backToChat();

    await open('Alfa');
    await start.click();
    await first.fill(recallText);
    await expect(dialog).toContainText('potresti aver già visto');
    await expect(pairCase).toHaveCount(0);
    await expect(review).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    verifying = false;

    await open('Beta');
    await dialog.getByRole('radio', { name: 'Usarlo in un caso' }).check();
    await start.click();
    await expect(first).toBeFocused();
    await first.fill(caseText);
    await expect(pairRecall).toBeVisible();
    await expect(pairCase).toHaveCount(0);
    await pairRecall.click();
    await expect(second).toBeFocused();
    await expect(dialog).toContainText('senza consultare gli appunti');
    expect(await page.content()).not.toContain(caseText);
    await second.fill('Ricordo che conta la copia da cui leggo.');
    await button('Passa alla pratica').click();
    await expect(dialog.getByText('Ricordo che conta la copia da cui leggo.')).toBeVisible();
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await expect(outcome).toHaveCount(0);
    await dialog.getByText('Risposte precedenti').click();
    await expect(dialog.getByText(caseText, { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    verifying = false;

    await nextTurn(2);
    await open('Alfa');
    await start.click();
    await first.fill(recallText);
    await pairCase.click();
    await second.fill(`  ${recallText.toUpperCase()} `);
    await review.click();
    await expect(dialog).toContainText('I due testi sono uguali');
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await backToChat();

    await nextTurn(3);
    await open('Alfa');
    await start.click();
    await first.fill(recallText);
    await first.press('Control+a');
    await first.press('Control+c');
    await first.fill('');
    await first.press('Control+v');
    await expect(dialog).toContainText('Hai incollato o trascinato del testo');
    await expect(first).toHaveValue(recallText);
    await expect(pairCase).toHaveCount(0);
    await review.click();
    await expect(dialog).toContainText('Hai incollato o trascinato del testo');
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await backToChat();

    await chat.getByRole('button', { name: 'Un indizio' }).click();
    await expect(chat.getByRole('paragraph').filter({ hasText: question(4) })).toBeVisible();
    await open('Alfa');
    await start.click();
    await first.fill(recallText);
    await expect(dialog.getByRole('status')).toContainText('potresti aver già visto');
    await expect(pairCase).toHaveCount(0);
    await review.click();
    await expect(dialog.getByText(recallText, { exact: true })).toBeVisible();
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await backToChat();

    await open('Beta');
    await dialog.getByRole('radio', { name: 'Ricordarlo' }).check();
    await start.click();
    await first.fill(recallText);
    await page.context().grantPermissions(['clipboard-write'], { origin: new URL(page.url()).origin });
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png! })]);
    });
    await first.press('Control+a');
    await first.press('Control+v');
    await expect(first).toHaveValue(recallText);
    await expect(pairCase).toBeVisible();
    await pairCase.click();
    await second.fill('Scelgo il metodo che legge dalla copia primaria, perché il dato cambia subito.');
    await review.click();
    await yesByKeyboard(recall);
    await yesByKeyboard(application);
    await yesByKeyboard(alone);
    await expect(outcome).toHaveText(/^Confermato da te · 4\/5/);
    await expect(outcome).toBeInViewport({ ratio: 0.99 });

    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 280, height: 180 });
    for (const [arrow, name] of [['ArrowRight', 'No'], ['ArrowLeft', 'Sì']] as const) {
      await page.keyboard.press(arrow);
      const selected = alone.getByRole('radio', { name, exact: true });
      await expect(selected).toBeChecked();
      await expect(selected).toBeFocused();
      await expect(selected).toBeInViewport({ ratio: 1 });
      expect(await selected.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el;
      })).toBe(true);
    }
    await page.setViewportSize(viewport);
    await backToChat();

    expect(writes).toEqual([]);
    await expect(chat).not.toContainText(recallText);
    await expect(chat).not.toContainText(caseText);
  } finally { await provider.close(); }
});
