// T17: the conversation log is paginated by cursor, and an open question offers «Rispondi», which cites it above the composer.
// Each step waits for the server fact first (the API snapshot) and then looks at the page.
import { expect, test, type Cookie } from '@playwright/test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openStudy, startProvider, type ProviderAnswer, type StudyProvider } from './support/fixtb-study';

const ask = (message: string): ProviderAnswer => ({ name: 'ask', args: { conceptId: 'a', intent: 'Verificare', presentation: { message }, response: { kind: 'free_text' } } });
const FIRST_QUESTION = 'Quale replica preferisci?';
const MESSAGES = 26;

test.describe.configure({ mode: 'serial' });

let provider: StudyProvider;
let signedIn: Cookie[] | undefined;
let projectId = '';
let tutorCalls = 0;

test.beforeAll(async () => {
  // The first call opens the conversation; the n-th message of the learner gets «Risposta n».
  provider = await startProvider((kind) => (kind === 'tutor' ? ask(tutorCalls++ === 0 ? FIRST_QUESTION : `Risposta ${tutorCalls - 1}`) : undefined), { secondNode: true });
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
});

test('an open question offers «Rispondi», which cites it in the composer, and the answer is linked to it', async ({ browser }) => {
  if (!signedIn) throw new Error('The first test did not leave a signed-in session.');
  const api = learnerApi(signedIn);
  // Leaving the node and coming back resumes the session: its last question was never answered and the conversation went past it.
  const first = (await api.getProject(projectId)).focus;
  const sessionId = first.activeSessionId!;
  await api.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: first.activationVersion, nodeId: 'b' });
  const away = (await api.getProject(projectId)).focus;
  await api.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'a', sessionId });
  await expect.poll(async () => (await api.getProject(projectId)).conversation?.entries.some((entry) => entry.open)).toBe(true);
  const open = (await api.getProject(projectId)).conversation!.entries.find((entry) => entry.open)!;

  const context = await browser.newContext({ baseURL: process.env.MENTAT_BASE_URL });
  try {
    await context.addCookies(signedIn);
    const page = await context.newPage();
    await page.goto('/');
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
    const stillOpen = (await api.getProject(projectId)).conversation!.entries.filter((entry) => entry.open);
    expect(stillOpen.map((entry) => entry.entryId)).not.toContain(open.entryId);
    await expect(chat.getByText('domanda aperta')).toHaveCount(stillOpen.length);
    await expect(chat.getByRole('button', { name: `Rispondi alla domanda: ${open.text}`, exact: true })).toHaveCount(0);
  } finally {
    await context.close();
  }
});
