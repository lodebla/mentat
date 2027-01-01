// T17: the conversation log is paginated by cursor, and an open question offers «Rispondi», which cites it above the composer.
// Each step waits for the server fact first (the API snapshot) and then looks at the page.
import type { Cookie } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { explainAnswer, openStudy, startProvider, type ProviderAnswer, type StudyProvider } from './support/fixtb-study';

// LEARNQA: a typed message answers a question only once the Tutor's turn that takes it gives a verdict on it. The Tutor here does as
// the prompt asks: it writes its question in `question`, and gives the verdict when its context says a message of the turn answers the
// open question (`rispostaOra`). A verdict with no such message is refused.
const ask = (message: string, previousAnswer?: 'correct'): ProviderAnswer => ({ name: 'ask', args: { conceptId: 'a', intent: 'Verificare', presentation: { message }, response: { kind: 'free_text' }, question: message, ...(previousAnswer ? { previousAnswer } : {}) } });
const answersNow = (request: string): boolean => /rispostaOra\\?":true/.test(request);
const FIRST_QUESTION = 'Quale replica preferisci?';
const MESSAGES = 26;

test.describe.configure({ mode: 'serial' });

let provider: StudyProvider;
let signedIn: Cookie[] | undefined;
let projectId = '';
let tutorCalls = 0;

test.beforeAll(async () => {
  // The first call opens the conversation; the n-th call after it gets «Risposta n», which confirms the learner's message as the
  // answer when the turn takes one.
  provider = await startProvider((kind, request) => {
    if (kind !== 'tutor') return;
    if (tutorRequestContext(request).richiesta_riformulazione) return explainAnswer('Una replica contiene una copia dei dati.');
    return tutorCalls++ === 0 ? ask(FIRST_QUESTION) : ask(`Risposta ${tutorCalls - 1}`, answersNow(request) ? 'correct' : undefined);
  }, { secondNode: true });
});
test.afterAll(async () => { await provider.close(); });

function learnerApi(cookies: readonly Cookie[]): MentatClient {
  const cookie = cookies.map((entry) => `${entry.name}=${entry.value}`).join('; ');
  return new MentatClient({ baseUrl: process.env.MENTAT_BASE_URL!, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
}

test('pages the log by cursor: the latest entries first, the older ones on request, with no reminder or counter', async ({ page }) => {
  const chat = await openStudy(page, provider, { email: 't17-log@example.test', topic: 'Storico a pagine' });
  signedIn = await page.context().cookies();
  const api = learnerApi(signedIn);
  projectId = (await api.listProjects())[0]!.projectId;
  await expect(chat.getByText(FIRST_QUESTION, { exact: true })).toBeVisible();
  const box = chat.getByLabel('Messaggio al Tutor');
  for (let number = 1; number <= MESSAGES; number += 1) {
    await box.fill(`Messaggio ${number}`);
    await chat.getByRole('button', { name: 'Invia', exact: true }).click();
    // The streamed text can be visible before the turn has committed to the log.
    await expect.poll(async () => (await api.getProject(projectId)).conversation?.entries.at(-1)?.text).toBe(`Risposta ${number}`);
    await expect(chat.getByText(`Risposta ${number}`, { exact: true })).toBeVisible();
  }

  // The server fact: the snapshot carries the latest page only, and the cursor of the older one.
  await expect.poll(async () => (await api.getProject(projectId)).conversation?.olderCursor).toBeGreaterThan(0);
  const snapshot = (await api.getProject(projectId)).conversation!;
  expect(snapshot.entries).toHaveLength(50);
  expect(snapshot.entries.at(-1)!.text).toBe(`Risposta ${MESSAGES}`);
  const older = await api.getConversationPage(projectId, { sessionId: snapshot.sessionId!, before: snapshot.olderCursor! });
  expect(older.entries.map((entry) => entry.text)).toContain(FIRST_QUESTION);
  expect(older.entries.every((entry) => entry.seq < snapshot.olderCursor!)).toBe(true);
  expect(older.olderCursor).toBeUndefined();

  // A conversation opened afresh shows the latest page only.
  await reloadConversation(page);
  await expect(chat.getByText(`Risposta ${MESSAGES}`, { exact: true })).toBeVisible();
  await expect(chat.getByText(FIRST_QUESTION, { exact: true })).toHaveCount(0);
  await chat.getByRole('button', { name: 'Mostra messaggi precedenti' }).click();
  await expect(chat.getByText(FIRST_QUESTION, { exact: true })).toBeVisible();
  await expect(chat.getByRole('button', { name: 'Mostra messaggi precedenti' })).toHaveCount(0);
  // The older entries come first, in order, before the ones of the page.
  await expect(chat.locator('.tutor-entry').first()).toContainText(FIRST_QUESTION);
  await expect(chat.locator('.tutor-entry').last()).toContainText(`Risposta ${MESSAGES}`);
  // Every question was answered: nothing is open, and there is no reminder or count of questions anywhere.
  await expect(chat.getByText('domanda aperta')).toHaveCount(0);
  await expect(chat.getByRole('button', { name: /^Rispondi/ })).toHaveCount(0);
  await expect(chat.getByText(/domande aperte|promemoria|da rispondere/i)).toHaveCount(0);

  // A new message pushes entries out of the latest page: everything already shown stays, in order, with no duplicate and no hole.
  await box.fill(`Messaggio ${MESSAGES + 1}`);
  await chat.getByRole('button', { name: 'Invia', exact: true }).click();
  await expect(chat.getByText(`Risposta ${MESSAGES + 1}`, { exact: true })).toBeVisible();
  const expected = [FIRST_QUESTION];
  for (let number = 1; number <= MESSAGES + 1; number += 1) expected.push(`Messaggio ${number}`, `Risposta ${number}`);
  await expect(chat.locator('.tutor-entry')).toContainText(expected);
  await expect(chat.getByRole('button', { name: 'Mostra messaggi precedenti' })).toHaveCount(0);
});

test('an open question offers «Rispondi», which cites it in the composer, and the answer is linked to it', async ({ browser }) => {
  if (!signedIn) throw new Error('The first test did not leave a signed-in session.');
  const api = learnerApi(signedIn);
  // Leaving the chat for a new one and coming back resumes it (ONECHAT: choosing a node alone moves the active chat): its last question
  // was never answered and the conversation went past it.
  const first = (await api.getProject(projectId)).focus;
  const sessionId = first.activeSessionId!;
  await api.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: first.activationVersion, nodeId: 'b', newChat: true });
  const away = (await api.getProject(projectId)).focus;
  await api.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'a', sessionId });
  await expect.poll(async () => (await api.getProject(projectId)).conversation?.entries.some((entry) => entry.open)).toBe(true);
  const open = (await api.getProject(projectId)).conversation!.entries.find((entry) => entry.open)!;

  const context = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  try {
    await context.addCookies(signedIn);
    const page = await context.newPage();
    await openOnlyProject(page);
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByText('domanda aperta')).toHaveCount(1);
    await expect(chat.getByText(/domande aperte|promemoria|da rispondere/i)).toHaveCount(0);
    await chat.getByRole('button', { name: /^Rispondi/ }).click();
    const citation = chat.getByLabel('Domanda a cui rispondi');
    await expect(citation).toContainText(`Rispondi a: «${open.text}»`);

    await chat.getByLabel('Messaggio al Tutor').fill('Preferisco la replica sincrona');
    await chat.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect.poll(async () => (await api.getProject(projectId)).conversation?.entries.find((entry) => entry.text === 'Preferisco la replica sincrona')?.replyToEntryId).toBe(open.entryId);
    await expect(citation).toHaveCount(0);
    // The answered question is no longer open. The one the resumption asked in the meantime went unanswered, and stays open: it is not counted or repeated.
    // The server fact first: the Tutor has answered the reply.
    await expect.poll(async () => {
      const conversation = (await api.getProject(projectId)).conversation!;
      const reply = conversation.entries.find((entry) => entry.text === 'Preferisco la replica sincrona')!;
      return conversation.status === 'idle' && conversation.entries.at(-1)!.author === 'tutor' && conversation.entries.at(-1)!.seq > reply.seq;
    }).toBe(true);
    const stillOpen = (await api.getProject(projectId)).conversation!.entries.filter((entry) => entry.open);
    expect(stillOpen.map((entry) => entry.entryId)).not.toContain(open.entryId);
    await expect(chat.getByText('domanda aperta')).toHaveCount(stillOpen.length);
    await expect(chat.getByRole('button', { name: `Rispondi alla domanda: ${open.text}`, exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('an open question loaded from an older page closes when it is answered elsewhere', async ({ browser }) => {
  if (!signedIn) throw new Error('The first test did not leave a signed-in session.');
  const api = learnerApi(signedIn);
  const snapshot = (await api.getProject(projectId)).conversation!;
  const forgotten = snapshot.entries.find((entry) => entry.open)!;
  const focus = (await api.getProject(projectId)).focus;
  // More than a page of conversation goes by: the question is out of the latest page, and still open.
  for (let number = 1; number <= 26; number += 1) {
    const last = (await api.getProject(projectId)).conversation!.entries.at(-1)!.seq;
    await api.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: snapshot.sessionId!, expectedActivationVersion: focus.activationVersion, text: `Altro ${number}` });
    await expect.poll(async () => { const entry = (await api.getProject(projectId)).conversation!.entries.at(-1)!; return entry.author === 'tutor' && entry.seq > last; }).toBe(true);
  }
  await expect.poll(async () => (await api.getProject(projectId)).conversation!.entries.some((entry) => entry.entryId === forgotten.entryId)).toBe(false);
  // Pages needed to reach it.
  let pages = 0;
  for (let cursor = (await api.getProject(projectId)).conversation!.olderCursor; cursor !== undefined;) {
    const page = await api.getConversationPage(projectId, { sessionId: snapshot.sessionId!, before: cursor });
    pages += 1;
    if (page.entries.some((entry) => entry.entryId === forgotten.entryId)) break;
    cursor = page.olderCursor;
  }

  const context = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  try {
    await context.addCookies(signedIn);
    const page = await context.newPage();
    await openOnlyProject(page);
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    const entries = chat.locator('.tutor-entry');
    await expect(entries.last()).toContainText('Risposta');
    for (let step = 0; step < pages; step += 1) {
      const shown = await entries.count();
      await chat.getByRole('button', { name: 'Mostra messaggi precedenti' }).click();
      await expect.poll(() => entries.count()).toBeGreaterThan(shown);
    }
    const reply = chat.getByRole('button', { name: `Rispondi alla domanda: ${forgotten.text}`, exact: true });
    await expect(reply).toBeVisible();
    await reply.click();
    const citation = chat.getByLabel('Domanda a cui rispondi');
    await expect(citation).toContainText(`Rispondi a: «${forgotten.text}»`);
    const input = chat.getByLabel('Messaggio al Tutor');
    await input.fill('/shorter');
    await input.press('Enter');
    await expect(entries.last()).toContainText('Una replica contiene una copia dei dati.');
    await reloadConversation(page);
    await expect(reply).toHaveCount(0);
    await chat.getByRole('button', { name: 'Torna alla domanda' }).click();
    const focused = chat.locator('.tutor-entry:focus');
    await expect(focused).toContainText(forgotten.text);
    await expect(focused).toBeInViewport();
    await expect(citation).toHaveCount(0);
    await reply.click();
    await expect(citation).toContainText(forgotten.text);

    const composer = chat.getByLabel('Messaggio al Tutor');
    await composer.fill('La mia risposta rimane per questa domanda');

    // Another tab answers it: this one, with no reload, no longer offers it.
    await api.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: snapshot.sessionId!, expectedActivationVersion: focus.activationVersion, text: 'Rispondo da un altro schermo', replyToEntryId: forgotten.entryId });
    await expect.poll(async () => (await api.getProject(projectId)).conversation!.entries.find((entry) => entry.text === 'Rispondo da un altro schermo')?.replyToEntryId).toBe(forgotten.entryId);
    await expect(reply).toHaveCount(0);
    await expect(chat.getByRole('button', { name: 'Rivedi il chiarimento' })).toHaveCount(0);
    await expect(citation).toHaveCount(0);

    // Do not turn the draft into a reply to the newest question, even with the keyboard shortcut.
    await expect(chat.getByRole('button', { name: 'Invia', exact: true })).toBeDisabled();
    await composer.press('Control+Enter');
    await expect(composer).toHaveValue('La mia risposta rimane per questa domanda');
    await chat.getByRole('button', { name: 'Scrivi senza citazione' }).click();
    await expect(chat.getByRole('button', { name: 'Invia', exact: true })).toBeEnabled();
    await expect(composer).toHaveValue('La mia risposta rimane per questa domanda');

    // More than a page of conversation goes by: the answer leaves the latest page, and the question it closed stays closed.
    const answer = (await api.getProject(projectId)).conversation!.entries.find((entry) => entry.text === 'Rispondo da un altro schermo')!;
    for (let number = 1; number <= MESSAGES; number += 1) {
      const last = (await api.getProject(projectId)).conversation!.entries.at(-1)!.seq;
      await api.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: snapshot.sessionId!, expectedActivationVersion: focus.activationVersion, text: `Dopo ${number}` });
      await expect.poll(async () => { const entry = (await api.getProject(projectId)).conversation!.entries.at(-1)!; return entry.author === 'tutor' && entry.seq > last; }).toBe(true);
    }
    await expect.poll(async () => (await api.getProject(projectId)).conversation!.entries.some((entry) => entry.entryId === answer.entryId)).toBe(false);
    await expect(entries.last()).toContainText(`Risposta ${tutorCalls - 1}`);
    await expect(chat.getByText(forgotten.text, { exact: true })).toBeVisible();
    await expect(reply).toHaveCount(0);
    await expect(citation).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('an implicit return finds the latest open question outside the loaded page', async ({ page }) => {
  if (!signedIn) throw new Error('The first test did not leave a signed-in session.');
  const api = learnerApi(signedIn);
  const { conversation, focus } = await api.getProject(projectId);
  const question = conversation!.entries.at(-1)!;
  expect(question.action).toBe('ask');
  // The learner asks for help on another screen. No question supersedes this one, but it leaves the latest page.
  for (let n = 0; n < MESSAGES; n += 1) {
    const receipt = await api.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId: conversation!.sessionId!,
      expectedActivationVersion: focus.activationVersion, entryId: question.entryId, choice: 'example' });
    await expect.poll(async () => (await api.getProject(projectId)).conversation!.entries.at(-1)?.rephraseRequestSeq).toBe(receipt.seq);
  }
  await page.context().addCookies(signedIn);
  await openOnlyProject(page);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  await expect(chat.getByText(question.text, { exact: true })).toHaveCount(0);
  const input = chat.getByLabel('Messaggio al Tutor');
  await input.fill('/shorter');
  await input.press('Enter');
  await chat.getByTestId('tutor-return-back').click();
  await expect(chat.locator('.tutor-entry:focus')).toContainText(question.text);
});
