import { expect, test } from './support/audited-test';
import type { SendTutorMessageRequest } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { reloadConversation } from '../../packages/testing/src/browser';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

const topic = 'Viaggio per la riunione';
const question = 'Quale mezzo prendi per arrivare in sede?';
const explanation = 'Conto i minuti di ogni tratta e li sommo.';
const suggested = 'Prendo il treno delle 7';
const choice = 'Prendo il treno delle 8';
const suggestion = 'Il treno conviene perché evita il traffico.';
const vague = 'Perché è meglio.';
const reason = 'Per me *meglio* vuol dire arrivare entro le 9, cioè **prima** della riunione.';
const quote = '*meglio* vuol dire arrivare entro le 9, cioè **prima** della riunione';
const critic = (presentation: object) => ({ name: 'explain', args: { conceptId: 'decision', intent: 'critico', presentation } });
const tools = (body: string) => (JSON.parse(body) as { tools: { function: { name: string } }[] }).tools.map((tool) => tool.function.name);
const occurrences = (body: string, text: string) => body.split(text).length - 1;

test('il Critico riceve solo la scelta e la risposta, restringe un punto e si ferma senza catturare la domanda di studio', async ({ page }) => {
  test.setTimeout(140_000);
  const requests: string[] = [];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    switch (requests.length) {
      case 1: return { name: 'ask', args: { conceptId: 'a', question, intent: 'Scegliere', presentation: { message: question },
        response: { kind: 'choice', options: ['Il treno.', 'L’auto.'] } } };
      case 2: return critic({ message: suggestion });
      case 3: return critic({ kind: 'criterio' });
      case 4: return critic({ kind: 'termine', quote: 'meglio' });
      case 5: return critic({ kind: 'motivata', quote });
      default: return explainAnswer('Il treno arriva alle 8:40.');
    }
  });
  try {
    const chat = await openStudy(page, provider, { email: 'b03-critico@example.test', topic });
    const source = chat.locator('[data-entry-id]').filter({ has: page.getByText(question, { exact: true }) });
    await expect(source).toBeVisible();
    const sourceId = await source.getAttribute('data-entry-id');
    const posts: SendTutorMessageRequest[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/commands/send_tutor_message')) posts.push(request.postDataJSON()); });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Teach Back', exact: true });
    const radio = (name: string) => dialog.getByRole('radio', { name, exact: true });
    const draft = dialog.getByLabel('La tua spiegazione');
    const decision = dialog.getByLabel('La tua scelta');
    const sendChoice = dialog.getByRole('button', { name: 'Invia scelta' });
    const answerCritic = chat.getByRole('button', { name: 'Rispondi al Critico' });
    const answer = dialog.getByLabel('La tua risposta');
    const sendAnswer = dialog.getByRole('button', { name: 'Invia risposta' });
    const tutorTexts = chat.locator('[data-author="tutor"] .tutor-text');
    const nextTutor = async (before: number) => {
      await expect(tutorTexts).toHaveCount(before + 1);
      await expect(tutorTexts.last()).not.toBeEmpty();
      return (await tutorTexts.last().textContent())!.trim();
    };
    const asked = (text: string) => { expect(text).toMatch(/^[^?？]*\?$/u); return text.replace(/^Tutor:\s*/u, ''); };

    await test.step('B03 critico 1: ruolo e bozza senza travasi, nessun invio', async () => {
      await chat.getByRole('button', { name: 'Teach Back', exact: true }).press('Enter');
      await dialog.getByLabel('Concetto', { exact: true }).fill(topic);
      await draft.fill(explanation);
      await radio('Sceglie il Tutor').press('ArrowRight');
      await expect(radio('Spiega')).toBeChecked();
      await radio('Spiega').press('ArrowRight');
      await expect(radio('Critico')).toBeChecked();
      await expect(decision).toHaveValue('');
      await expect(sendChoice).toBeDisabled();
      await radio('Critico').press('ArrowRight');
      await expect(radio('Allievo')).toBeChecked();
      await expect(draft).toHaveValue(explanation);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      expect(posts).toEqual([]);
    });

    await test.step('B03 critico 2: /feynman da tastiera, argomento modificabile prima di partire', async () => {
      const pasted = `/feynman ${choice}\n${explanation}`;
      await editor.fill(pasted);
      await expect(chat.getByTestId('tutor-command')).toContainText('solo la scelta su una riga');
      await expect(chat.getByTestId('tutor-send')).toBeDisabled();
      await editor.press('Enter');
      await expect(editor).toHaveValue(pasted);
      await editor.fill(`/feynman ${'x'.repeat(201)}`);
      await expect(chat.getByTestId('tutor-command')).toContainText('Accorcia la scelta (201/200)');
      await expect(chat.getByTestId('tutor-send')).toBeDisabled();
      expect(posts).toEqual([]);
      await editor.fill('/fe');
      await editor.press('ArrowDown');
      await editor.press('Enter');
      await expect(editor).toHaveValue('/feynman ');
      await editor.press('Enter');
      await expect(radio('Critico')).toBeChecked();
      await expect(decision).toHaveValue('');
      await page.keyboard.press('Escape');
      await editor.fill(`/feynman ${suggested}`);
      await editor.press('Enter');
      await expect(radio('Critico')).toBeChecked();
      await expect(decision).toHaveValue(suggested);
      await expect(decision).toBeFocused();
      await radio('Critico').press('ArrowRight');
      await expect(draft).not.toHaveValue(new RegExp(suggested));
      await radio('Allievo').press('ArrowLeft');
      await expect(decision).toHaveValue(suggested);
      await decision.fill(choice);
      await expect(decision).toHaveValue(choice);
      expect(posts).toEqual([]);
      expect(requests).toHaveLength(1);
    });

    await test.step('B03 critico 3: la scelta parte da sola, il suggerimento rifiutato non compare', async () => {
      const before = await tutorTexts.count();
      const sent = page.waitForRequest((request) => request.url().endsWith('/commands/send_tutor_message'));
      await sendChoice.press('Enter');
      await expect(dialog).toHaveCount(0);
      await expect(answerCritic).toBeVisible();
      asked(await nextTutor(before));
      await expect(page.getByText(suggestion)).toHaveCount(0);
      expect(requests).toHaveLength(3);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ text: choice });
      expect(posts[0]?.teachBack).toEqual({ conceptId: 'a', afterTurnId: expect.any(String), strategy: 'critico', critic: 'choice' });
      expect(posts[0]?.replyToEntryId).toBeUndefined();
      expect(posts[0]?.attachments).toBeUndefined();
      const endpoint = (await sent).url();
      const original = posts[0]!;
      for (const extra of [{ topic }, { critic: undefined }, { critic: 'answer', choiceEntryId: sourceId }, { focus: 'limite' }]) {
        const data = { ...original, commandId: newCommandId(), teachBack: { ...original.teachBack, ...extra } };
        const response = await page.request.post(endpoint, { data });
        expect(response.status()).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_request' });
      }
      for (const body of requests.slice(1, 3)) {
        expect(tutorRequestContext(body)).toEqual({ conceptId: 'decision', choice });
        expect(tools(body)).toEqual(['explain']);
        expect(occurrences(body, choice)).toBe(1);
        for (const absent of [topic, question, explanation, suggested]) expect(body).not.toContain(absent);
      }
    });

    await test.step('B03 critico 4: risposta vaga, una sola domanda che restringe la parola citata', async () => {
      const first = (await tutorTexts.last().textContent())!.trim();
      await answerCritic.press('Enter');
      await expect(dialog).toContainText(choice);
      await expect(dialog).toContainText(asked(first));
      await expect(answer).toHaveValue('');
      await expect(answer).toBeFocused();
      const before = await tutorTexts.count();
      await answer.fill(vague);
      await sendAnswer.press('Enter');
      const narrowed = await nextTutor(before);
      asked(narrowed);
      expect(occurrences(narrowed, 'meglio')).toBe(1);
      expect(posts[1]).toMatchObject({ text: vague });
      expect(posts[1]?.teachBack).toEqual({ conceptId: 'a', afterTurnId: expect.any(String), strategy: 'critico', critic: 'answer' });
      expect(posts[1]?.replyToEntryId).toBeUndefined();
      expect(tutorRequestContext(requests[3]!)).toEqual({ conceptId: 'decision', choice, focus: 'criterio', answer: vague });
      expect(tools(requests[3]!)).toEqual(['explain']);
      for (const absent of [topic, question, suggestion]) expect(requests[3]).not.toContain(absent);
    });

    await test.step('B03 critico 5: dopo il ricaricamento la difesa riprende vuota e la domanda di studio resta intatta', async () => {
      const narrowed = (await tutorTexts.last().textContent())!.trim();
      await answerCritic.press('Enter');
      await expect(answer).toHaveValue('');
      await page.keyboard.press('Escape');
      await reloadConversation(page);
      await chat.getByRole('button', { name: 'Riprendi la domanda' }).press('Enter');
      await expect(source).toBeFocused();
      await expect(source.getByRole('button', { name: 'Il treno.' })).toBeVisible();
      await answerCritic.press('Enter');
      await expect(dialog).toContainText(choice);
      await expect(dialog).toContainText(asked(narrowed));
      await expect(answer).toHaveValue('');
      expect(posts).toHaveLength(2);
      expect(requests).toHaveLength(4);
    });

    await test.step('B03 critico 6: chiusura motivata con citazione letterale e asterischi, nessuna prosecuzione', async () => {
      const before = await tutorTexts.count();
      await answer.fill(reason);
      await sendAnswer.press('Enter');
      const closure = await nextTutor(before);
      expect(occurrences(closure, quote)).toBe(1);
      expect(closure).not.toMatch(/[?？]/u);
      await expect(answerCritic).toHaveCount(0);
      await expect(chat.getByRole('button', { name: 'Indica la scelta' })).toHaveCount(0);
      expect(posts[2]?.teachBack).toEqual({ conceptId: 'a', afterTurnId: expect.any(String), strategy: 'critico', critic: 'answer' });
      expect(tutorRequestContext(requests[4]!)).toEqual({ conceptId: 'decision', choice, focus: 'termine', answer: reason });
      expect(requests[4]).not.toContain(vague);
      expect(requests).toHaveLength(5);
    });

    await test.step('B03 critico 7: l’opzione originale riceve una risposta ordinaria', async () => {
      await chat.getByRole('button', { name: 'Riprendi la domanda' }).press('Enter');
      await expect(source).toBeFocused();
      expect(posts).toHaveLength(3);
      await source.getByRole('button', { name: 'Il treno.' }).press('Enter');
      await expect(chat.getByText('Il treno arriva alle 8:40.', { exact: true })).toBeVisible();
      expect(posts[3]).toMatchObject({ text: 'Il treno.', replyToEntryId: sourceId });
      expect(posts[3]?.teachBack).toBeUndefined();
      expect(tutorRequestContext(requests[5]!)).not.toHaveProperty('choice');
      expect(requests).toHaveLength(6);
      await expect(page.getByText(suggestion)).toHaveCount(0);
    });
  } finally { await provider.close(); }
});
