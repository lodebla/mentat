import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openProject } from '../../packages/testing/src/browser';

// Review findings of T16 on the read-only view a tab keeps after another tab moved the project to a different node.
const options = ['Nessuno', 'Circa 200 ms', 'Diversi secondi'];
interface Scripted { name: string; args: object; /** The turn stops in the middle of its message until this settles. */ hold?: Promise<void> }
const tutorActions: Scripted[] = [];
const performanceId = crypto.randomUUID();
let client: MentatClient;
let cookie = '';
let origin = '';

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const names = (JSON.parse(body) as { tools: { function: { name: string } }[] }).tools.map((tool) => tool.function.name);
    const isTutor = names.includes('explain');
    const next: Scripted = isTutor
      ? tutorActions.shift() ?? { name: 'explain', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } }
      : { name: 'propose_roadmap', args: { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'b', title: 'Beta', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 'a1', conceptId: 'a', revision: '1', statement: 'Alfa 1', requiredLevel: 2 }, { id: 'b1', conceptId: 'b', revision: '1', statement: 'Beta 1', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Prevedere il ritardo', conceptIds: ['a', 'b'] }] } };
    const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const json = JSON.stringify(next.args);
    const split = next.hold ? json.indexOf('Parte iniziale') + 'Parte iniziale'.length : json.length;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: next.name, arguments: json.slice(0, split) } }] }));
    void (next.hold ?? Promise.resolve()).then(() => {
      response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: json.slice(split) } }] }));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    });
  });
});

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ baseURL }) => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string' || !baseURL) throw new Error('Missing browser harness');
  origin = baseURL;
  client = new MentatClient({ baseUrl: baseURL, fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
    return response;
  } });
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 'f16-browser@example.test', birthYear: 1990, password: 'a-f16-browser-password' });
  const credential = await fetch(`${baseURL}/api/admin/credentials`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` }) });
  const { credentialId } = await credential.json() as { credentialId: string };
  for (const role of ['roadmap_generator', 'tutor', 'artifact_generator'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  // The first telemetry choice is made here: the page never shows its gate, which appears only after the page has loaded.
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
});

test.afterAll(async () => { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; });

/** A project on node «a» with a conversation: the Tutor has said `message` (a predict block when `predict`), a server fact before the browser is asked to show it. */
async function newStudy(topic: string, message: string, predict = false): Promise<{ projectId: string; sessionId: string }> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Repliche', expectedCapabilities: 'Prevedere' } });
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Prevedere il ritardo' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'a' });
  const sessionId = activation.refs.sessionId!;
  tutorActions.push(predict
    ? { name: 'artifact', args: { conceptId: 'a', intent: 'Prevedere', presentation: { message }, artifact: { type: 'predict', question: 'Quanto ritardo vedrà la replica?', options, reveal: { text: 'La replica resta indietro.' } } } }
    : { name: 'explain', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message } } });
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Cominciamo' });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === message), { timeout: 30_000 }).toBe(true);
  return { projectId, sessionId };
}

/** What another tab does: starts a new chat on node «b», which this tab did not ask for (ONECHAT: choosing a node alone moves this chat). */
async function movedElsewhere(projectId: string): Promise<void> {
  const focus = (await client.getProject(projectId)).focus;
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'b', newChat: true });
}

/** Earlier tests leave their projects on the dashboard: the conversation opened is the one of the project with this topic. */
async function openChat(page: Page, topic: string): Promise<Locator> {
  const [name, ...value] = cookie.split('=');
  await page.context().addCookies([{ name: name!, value: value.join('='), url: new URL(origin).origin }]);
  await page.goto('/');
  await openProject(page, topic);
  await page.getByRole('region', { name: topic, exact: true }).getByRole('button', { name: 'Apri conversazione' }).click();
  return page.getByRole('region', { name: 'Conversazione di studio' });
}

test('the notice leaves the interactions of the node left unusable: a prediction cannot be chosen from the read-only view', async ({ page }) => {
  const { projectId } = await newStudy('Interazioni sospese', 'Prima prova a prevedere.', true);
  const chat = await openChat(page, 'Interazioni sospese');
  const block = chat.getByRole('group', { name: 'Quanto ritardo vedrà la replica?' });
  await expect(block.getByRole('radio').first()).toBeEnabled();
  await movedElsewhere(projectId);
  await expect(page.getByRole('alert').filter({ hasText: 'La sessione è passata a Beta in un’altra scheda.' })).toBeVisible();
  await expect(block.getByRole('radio')).toHaveCount(3);
  for (const radio of await block.getByRole('radio').all()) await expect(radio).toBeDisabled();
});

test('the streaming of the active node is not shown under the conversation of the node left', async ({ page }) => {
  const { projectId } = await newStudy('Streaming altrove', 'Messaggio del nodo Alfa.');
  const chat = await openChat(page, 'Streaming altrove');
  await movedElsewhere(projectId);
  await expect(page.getByRole('alert').filter({ hasText: 'in un’altra scheda' })).toBeVisible();
  // Another tab opens Beta, whose first turn stops in the middle of its message.
  const release = Promise.withResolvers<void>();
  tutorActions.push({ name: 'explain', args: { conceptId: 'b', intent: 'Spiegare', presentation: { message: 'Parte iniziale di Beta e il resto.' } }, hold: release.promise });
  const other = await page.context().newPage();
  try {
    const otherChat = await openChat(other, 'Streaming altrove');
    await expect(otherChat.getByText('Parte iniziale', { exact: false })).toBeVisible();
    await expect(chat.getByText('Parte iniziale', { exact: false })).toHaveCount(0);
    await expect(chat.getByText('Sto leggendo', { exact: false })).toHaveCount(0);
    await expect(chat.getByText('Il Tutor sta rispondendo…')).toHaveCount(0);
    // The same words are available to this tab once it follows the active node.
    await page.getByRole('button', { name: 'Vai alla sessione attiva' }).click();
    await expect(chat.getByText('Parte iniziale', { exact: false })).toBeVisible();
  } finally { release.resolve(); await other.close(); }
});

test('a session erased while a tab shows it read-only disappears from that tab too', async ({ page }) => {
  const message = 'Messaggio da cancellare.';
  const { projectId, sessionId } = await newStudy('Cancellazione con scheda indietro', message);
  const chat = await openChat(page, 'Cancellazione con scheda indietro');
  await expect(chat.getByText(message)).toBeVisible();
  await movedElsewhere(projectId);
  await expect(page.getByRole('alert').filter({ hasText: 'in un’altra scheda' })).toBeVisible();
  await expect(chat.getByText(message)).toBeVisible();

  expect(execFileSync('pnpm', ['exec', 'tsx', 'apps/cli/src/index.ts', 'erase', '--session', sessionId], { encoding: 'utf8' }).trim()).toBe('Session erased.');
  await expect.poll(async () => (await client.getProject(projectId)).focus.sessions.some((session) => session.sessionId === sessionId)).toBe(false);
  await expect(page.getByText('Il supporto è stato cancellato su richiesta.')).toBeVisible();
  // The tab reopens the conversation: it is the one of the active session, and nothing of the erased one is left.
  const reopen = page.getByRole('region', { name: 'Cancellazione con scheda indietro', exact: true }).getByRole('button', { name: 'Apri conversazione' });
  if (await reopen.isVisible()) await reopen.click();
  // Beta, the active node, speaks: the tab shows it, not the copy it kept of Alfa.
  tutorActions.push({ name: 'explain', args: { conceptId: 'b', intent: 'Spiegare', presentation: { message: 'Risposta su Beta.' } } });
  const focus = (await client.getProject(projectId)).focus;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Parliamo di Beta' });
  await expect(chat.getByText('Risposta su Beta.')).toBeVisible();
  await expect(page.getByText(message)).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: 'in un’altra scheda' })).toHaveCount(0);
});

test('the same chat moved to another node by another tab: this tab follows it on the new node, with no notice, and writes there', async ({ page }) => {
  // ONECHAT (D15-D17): the notice and the disabled composer are for another chat only; a move of the same chat is followed.
  const message = 'Messaggio della sezione Alfa.';
  const { projectId, sessionId } = await newStudy('Stessa chat su Beta', message);
  const chat = await openChat(page, 'Stessa chat su Beta');
  await expect(chat.getByText(message)).toBeVisible();
  const before = (await client.getProject(projectId)).focus;
  // The Tutor opens the new section on Beta, and then answers the message of this tab: both on Beta.
  tutorActions.push({ name: 'explain', args: { conceptId: 'b', intent: 'Spiegare', presentation: { message: 'Benvenuto su Beta.' } } },
    { name: 'explain', args: { conceptId: 'b', intent: 'Spiegare', presentation: { message: 'Risposta su Beta.' } } });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: before.activationVersion, nodeId: 'b' });
  // The server fact first: the same chat is active, on Beta, with a new activation version and a section of its own.
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return { sessionId: snapshot.focus.activeSessionId, node: snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.nodeId,
      newVersion: snapshot.focus.activationVersion > before.activationVersion, sections: snapshot.conversation?.sections?.map((section) => section.nodeId) };
  }).toEqual({ sessionId, node: 'b', newVersion: true, sections: ['a', 'b'] });
  const moved = (await client.getProject(projectId)).focus;

  // This tab follows: Beta in the header, the new section under the old one, no notice, a usable composer.
  await expect(page.getByTestId('study-active-node')).toHaveText('Nodo attivo: Beta');
  await expect(chat.getByTestId('tutor-section-heading')).toHaveText(['Alfa', 'Beta']);
  await expect(chat.getByText(message)).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'in un’altra scheda' })).toHaveCount(0);
  const box = chat.getByLabel('Messaggio al Tutor');
  await expect(box).toBeEnabled();
  // The opening of Beta is delivered and the chat is idle before this tab writes: the message is not queued behind a running turn.
  await expect.poll(async () => { const conversation = (await client.getProject(projectId)).conversation; return conversation?.status === 'idle' && conversation.entries.some((entry) => entry.author === 'tutor' && entry.nodeId === 'b' && entry.text === 'Benvenuto su Beta.'); }, { timeout: 30_000 }).toBe(true);
  await expect(chat.getByText('Benvenuto su Beta.')).toBeVisible();

  // A message sent from this tab is accepted with the new version and belongs to Beta.
  await box.fill('Scrivo dalla scheda rimasta');
  await chat.getByRole('button', { name: 'Invia', exact: true }).click();
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    const sent = snapshot.conversation?.entries.find((entry) => entry.text === 'Scrivo dalla scheda rimasta');
    return sent ? { sessionId: sent.sessionId, nodeId: sent.nodeId, queued: sent.delivery === 'queued', version: snapshot.focus.activationVersion } : null;
  }).toEqual({ sessionId, nodeId: 'b', queued: false, version: moved.activationVersion });
  await expect(chat.getByText('Scrivo dalla scheda rimasta')).toBeVisible();
  await expect(page.getByText('Questa scheda non era aggiornata', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: 'in un’altra scheda' })).toHaveCount(0);
});
