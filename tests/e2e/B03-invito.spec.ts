import { expect, test } from './support/audited-test';
import type { SendTutorMessageRequest } from '../../packages/contract/src/index';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

const topic = 'Archivio delle fatture';
const question = 'Dove conservi le fatture del 2025?';
const explanation = 'Ho scelto Postgres perché il gruppo lo conosce e i backup ci sono già.';
const suggestion = 'Postgres va bene perché è affidabile.';
const withReasons = 'Postgres, perché il gruppo lo conosce';
const choice = 'Scelgo Postgres invece di SQLite.';
const refusal = 'Non lo so, preferisco fermarmi qui.';
const ordinary = 'Torniamo alle fatture.';
const critic = (presentation: object) => ({ name: 'explain', args: { conceptId: 'decision', intent: 'critico', presentation } });

test.use({ hasTouch: true });
test('l’invito del Tutor non diventa una scelta, la persona la indica e il Critico si ferma quando resta aperta', async ({ page }) => {
  test.setTimeout(140_000);
  const requests: string[] = [];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    switch (requests.length) {
      case 1: return { name: 'ask', args: { conceptId: 'a', question, intent: 'Scegliere', presentation: { message: question }, response: { kind: 'free_text' } } };
      case 2: return { name: 'explain', args: { conceptId: 'a', intent: 'critico', presentation: { message: suggestion } } };
      case 3: return { name: 'explain', args: { conceptId: 'a', intent: 'critico', presentation: { kind: 'invito' } } };
      case 4: return critic({ kind: 'riformula' });
      case 5: return critic({ kind: 'confronto' });
      case 6: return critic({ kind: 'aperta' });
      default: return explainAnswer('Partiamo dalla cartella condivisa.');
    }
  });
  try {
    const chat = await openStudy(page, provider, { email: 'b03-invito@example.test', topic });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    const posts: SendTutorMessageRequest[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/commands/send_tutor_message')) posts.push(request.postDataJSON()); });
    const dialog = page.getByRole('dialog', { name: 'Teach Back', exact: true });
    const decision = dialog.getByLabel('La tua scelta');
    const sendChoice = dialog.getByRole('button', { name: 'Invia scelta' });
    const indicate = chat.getByRole('button', { name: 'Indica la scelta' });
    const answerCritic = chat.getByRole('button', { name: 'Rispondi al Critico' });
    const answer = dialog.getByLabel('La tua risposta');
    const sendAnswer = dialog.getByRole('button', { name: 'Invia risposta' });
    const tutorTexts = chat.locator('[data-author="tutor"] .tutor-text');
    const nextTutor = async (before: number) => {
      await expect(tutorTexts).toHaveCount(before + 1);
      await expect(tutorTexts.last()).not.toBeEmpty();
      return (await tutorTexts.last().textContent())!.trim();
    };

    await test.step('B03 invito 1: la spiegazione delegata riceve solo un invito, mai il suggerimento', async () => {
      await chat.getByRole('button', { name: 'Teach Back', exact: true }).tap();
      await expect(dialog.getByRole('radio', { name: 'Sceglie il Tutor' })).toBeChecked();
      await dialog.getByLabel('La tua spiegazione').fill(explanation);
      const before = await tutorTexts.count();
      await dialog.getByRole('button', { name: 'Invia spiegazione' }).tap();
      await nextTutor(before);
      await expect(indicate).toBeVisible();
      await expect(answerCritic).toHaveCount(0);
      await expect(page.getByText(suggestion)).toHaveCount(0);
      expect(requests).toHaveLength(3);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ text: explanation });
      expect(posts[0]?.teachBack).toEqual({ conceptId: 'a', afterTurnId: expect.any(String) });
    });

    await test.step('B03 invito 2: la scelta nasce vuota e una scelta con motivi torna da riformulare', async () => {
      await indicate.tap();
      await expect(dialog.getByRole('radio', { name: 'Critico' })).toBeChecked();
      await expect(decision).toHaveValue('');
      await expect(sendChoice).toBeDisabled();
      await expect(sendChoice).toBeInViewport({ ratio: 1 });
      expect(requests).toHaveLength(3);
      await decision.fill(withReasons);
      const before = await tutorTexts.count();
      await sendChoice.tap();
      await nextTutor(before);
      await expect(indicate.last()).toBeVisible();
      await expect(answerCritic).toHaveCount(0);
      expect(posts[1]).toMatchObject({ text: withReasons });
      expect(posts[1]?.teachBack).toEqual({ conceptId: 'a', afterTurnId: expect.any(String), strategy: 'critico', critic: 'choice' });
      expect(tutorRequestContext(requests[3]!)).toEqual({ conceptId: 'decision', choice: withReasons });
      for (const absent of [explanation, question, topic, suggestion]) expect(requests[3]).not.toContain(absent);
    });

    await test.step('B03 invito 3: a 320x568 la sola scelta riceve una domanda e la difesa resta leggibile', async () => {
      await page.setViewportSize({ width: 320, height: 568 });
      await indicate.tap();
      await expect(decision).toHaveValue('');
      await decision.fill(choice);
      await expect(sendChoice).toBeInViewport({ ratio: 1 });
      const before = await tutorTexts.count();
      await sendChoice.tap();
      const asked = await nextTutor(before);
      expect(asked).toMatch(/^[^?？]*\?$/u);
      await answerCritic.tap();
      await expect(dialog).toContainText(choice);
      await expect(answer).toHaveValue('');
      await expect(sendAnswer).toBeInViewport({ ratio: 1 });
      expect(tutorRequestContext(requests[4]!)).toEqual({ conceptId: 'decision', choice });
      expect(requests[4]).not.toContain(withReasons);
    });

    await test.step('B03 invito 4: chi non sa rispondere chiude la difesa, senza insistenza né prosecuzione', async () => {
      await answer.fill(refusal);
      const before = await tutorTexts.count();
      await sendAnswer.tap();
      const closure = await nextTutor(before);
      expect(closure).not.toMatch(/[?？]/u);
      await expect(answerCritic).toHaveCount(0);
      expect(posts[3]).toMatchObject({ text: refusal });
      expect(posts[3]?.teachBack).toEqual({ conceptId: 'a', afterTurnId: expect.any(String), strategy: 'critico', critic: 'answer' });
      expect(tutorRequestContext(requests[5]!)).toEqual({ conceptId: 'decision', choice, focus: 'confronto', answer: refusal });
      expect(requests).toHaveLength(6);
    });

    await test.step('B03 invito 5: il messaggio successivo resta ordinario', async () => {
      const editor = chat.getByLabel('Messaggio al Tutor');
      await editor.fill(ordinary);
      await editor.press('Enter');
      await expect(chat.getByText('Partiamo dalla cartella condivisa.', { exact: true })).toBeVisible();
      expect(posts[4]).toMatchObject({ text: ordinary });
      expect(posts[4]?.teachBack).toBeUndefined();
      const context = tutorRequestContext(requests[6]!);
      expect(context).not.toHaveProperty('choice');
      expect(context).not.toHaveProperty('answer');
      expect(requests).toHaveLength(7);
      await expect(page.getByText(suggestion)).toHaveCount(0);
    });
  } finally { await provider.close(); }
});
