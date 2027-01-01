// Shared set-up of the FIXTB browser specs: a controlled provider and a learner who has an active study session.
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { expect, type Locator, type Page } from '@playwright/test';

export type ProviderKind = 'tutor' | 'generator' | 'roadmap';
/** The tool call the provider makes, optionally only after `hold` has resolved. */
export interface ProviderAnswer { name: string; args: object; hold?: Promise<void>; rateLimited?: boolean }
export interface StudyProvider { readonly url: string; readonly performanceId: { current: string }; close(): Promise<void> }

export const explainAnswer = (message: string): ProviderAnswer => ({ name: 'explain', args: { conceptId: 'a', intent: 'Rispondere', presentation: { message } } });
export const artifactAnswer = (message: string, artifact: object): ProviderAnswer => ({ name: 'artifact', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message }, artifact } });

/**
 * `respond` decides each Tutor or generator call, and may read the request the model received (`request`, the body as sent); the roadmap
 * is fixed (node «Alfa», with «Beta» too when `secondNode` is set). Returning `undefined` answers a Tutor call with a short explanation.
 */
export async function startProvider(respond: (kind: Exclude<ProviderKind, 'roadmap'>, request: string) => ProviderAnswer | undefined, options: { secondNode?: boolean; targetStatements?: readonly [string, string, string]; exercise?(tools: string[], request: string): ProviderAnswer | Promise<ProviderAnswer>; reviewer?(request: string): ProviderAnswer } = {}): Promise<StudyProvider> {
  const performanceId = { current: '' };
  const server: Server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', async () => {
      const payload = JSON.parse(body) as { tools: { function: { name: string } }[] };
      const names = payload.tools.map((tool) => tool.function.name);
      const kind: ProviderKind = names.includes('submit_artifact') ? 'generator' : names.includes('explain') || names.includes('submit_lesson') ? 'tutor' : 'roadmap';
      const answer: ProviderAnswer | undefined = options.exercise && names.some((name) => name.startsWith('submit_exercise_') || name === 'submit_solver_feedback')
        ? await options.exercise(names, body) : names.includes('submit_verdict') ? options.reviewer?.(body) : kind === 'roadmap'
        ? { name: 'propose_roadmap', args: { version: '1',
          concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }, ...(options.secondNode ? [{ id: 'b', title: 'Beta', estimatedMinutes: 30, prerequisiteIds: [] }] : [])],
          targets: [...[1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: options.targetStatements?.[n - 1] ?? `Alfa ${n}`, requiredLevel: 2 })), ...(options.secondNode ? [{ id: 'b1', conceptId: 'b', revision: '1', statement: 'Beta 1', requiredLevel: 2 }] : [])],
          performances: [{ id: performanceId.current, description: 'Risultato', conceptIds: options.secondNode ? ['a', 'b'] : ['a'] }] } }
        : respond(kind, body) ?? (kind === 'tutor' ? explainAnswer('Va bene.') : undefined);
      if (!answer) { response.writeHead(500, { 'content-type': 'application/json' }); response.end('{}'); return; }
      if (answer.rateLimited) {
        void (answer.hold ?? Promise.resolve()).then(() => {
          response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
          response.end('{"error":{"message":"Rate limited"}}');
        });
        return;
      }
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      void (answer.hold ?? Promise.resolve()).then(() => {
        response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: answer.name, arguments: JSON.stringify(answer.args) } }] }));
        response.write(chunk({}, 'tool_calls'));
        response.end('data: [DONE]\n\n');
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    performanceId,
    async close() {
      server.closeAllConnections();
      if (server.listening) { const closed = once(server, 'close'); server.close(); await closed; }
    },
  };
}

/** Signs the first learner up, configures the roles, accepts every disclosure and opens the conversation of a fresh study session. */
export async function openStudy(page: Page, provider: StudyProvider, options: { email: string; topic: string; generator?: boolean; imageInput?: boolean; bootstrapCode?: string; onMap?: () => Promise<void>; firstReplyHeld?: boolean; onTelemetry?: () => Promise<void>; onPreparation?: () => Promise<void> }): Promise<Locator> {
  const code = options.bootstrapCode ?? process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('Bootstrap token unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill(options.email);
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-fixtb-browser-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await options.onTelemetry?.();
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const roles = ['roadmap_generator', 'tutor', ...(options.generator ? ['artifact_generator'] : [])];
  const statuses = await page.evaluate(async ({ endpoint, roles: configured, imageInput }) => {
    const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
    const { credentialId } = await credential.json() as { credentialId: string };
    const results: number[] = [];
    for (const role of configured) results.push((await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: role === 'tutor' ? { imageInput } : {} }) })).status);
    const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
    for (const role of configured.filter((entry) => entry !== 'roadmap_generator')) {
      const disclosure = disclosures.find((entry) => entry.role === role)!;
      results.push((await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, disclosureId: disclosure.disclosureId }) })).status);
    }
    return results;
  }, { endpoint: provider.url, roles, imageInput: options.imageInput });
  expect(statuses).toEqual([...roles.map(() => 201), ...roles.filter((role) => role !== 'roadmap_generator').map(() => 200)]);
  return createStudyProject(page, provider, options);
}

/** Starts at the project creation form with the provider already configured. */
export async function createStudyProject(page: Page, provider: StudyProvider, options: { topic: string; onMap?: () => Promise<void>; firstReplyHeld?: boolean; onPreparation?: () => Promise<void> }): Promise<Locator> {
  await page.getByLabel('Argomento').fill(options.topic);
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare');
  await page.getByTestId('create-project').click();
  const editor = page.getByRole('region', { name: `Competenze per ${options.topic}` });
  await options.onPreparation?.();
  await editor.getByRole('button', { name: 'Aggiungi competenza', exact: true }).click();
  const input = editor.getByLabel('Competenza 1');
  provider.performanceId.current = (await input.getAttribute('data-testid'))!.replace('performance-statement-', '');
  await input.fill('Risultato');
  await editor.getByRole('button', { name: 'Conferma competenze' }).click();
  const review = page.getByRole('region', { name: `Roadmap per ${options.topic}` });
  await review.getByRole('button', { name: 'Crea la roadmap' }).click();
  await expect(review.getByRole('strong').filter({ hasText: 'Alfa' })).toBeVisible();
  await review.getByRole('button', { name: 'Approva roadmap' }).click();
  await expect(review.getByText('Roadmap approvata', { exact: false })).toBeVisible();
  await options.onMap?.();
  await page.getByRole('button', { name: 'Alfa: disponibile' }).click();
  const activation = page.waitForResponse((response) => response.url().endsWith('/commands/activate_session'));
  await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
  expect((await activation).status()).toBe(200);
  // R13: «Studia questo nodo» opens the study view itself once the confirmed focus reaches the node; its conversation is the Tutor's.
  await expect(page.getByRole('button', { name: 'Roadmap', exact: true })).toBeVisible();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  // The text shows while the Tutor is still working: commands on its message wait for the saved one.
  if (!options.firstReplyHeld) await expect(chat.locator('.tutor-entry[data-author="tutor"]').first()).toBeVisible();
  return chat;
}

/** Counts the facts of each type that this page's event stream has delivered to its listeners: `window.__facts[type]`. */
export async function countStreamFacts(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const counts: Record<string, number> = {};
    (window as unknown as { __facts: Record<string, number> }).__facts = counts;
    const listen = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (this: EventSource, type: string, listener: EventListenerOrEventListenerObject, ...rest: unknown[]) {
      const counted = (event: Event) => {
        if (typeof listener === 'function') listener.call(this, event); else listener.handleEvent(event);
        counts[type] = (counts[type] ?? 0) + 1;
      };
      return (listen as (...all: unknown[]) => void).call(this, type, counted, ...rest);
    } as typeof EventSource.prototype.addEventListener;
  });
}

export const factCount = (page: Page, type: string): Promise<number> => page.evaluate((name) => (window as unknown as { __facts: Record<string, number> }).__facts[name] ?? 0, type);
