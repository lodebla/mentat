// T20: acceptance via API pubbliche con Postgres e worker reali.
// Ipotesi da adattare senza indebolire i comportamenti verificati:
// - `artifact` riusa un riferimento con `artifact: { artifactId, version }`;
// - `list_artifacts` riceve `{ conceptId }` e restituisce solo artefatti riutilizzabili;
// - `record_artifact_interaction` accetta `{ kind: 'report', value: { reason, text? } }`.
// Il ripiego grafico nel browser resta da verificare con Playwright, come indicato dal ticket.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectSnapshot, StaticArtifact } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type ProviderTool = { readonly function: { readonly name: string } };
type ProviderToolCall = { readonly id?: string; readonly function?: { readonly name?: string } };
type ProviderMessage = {
  readonly role?: string;
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly ProviderToolCall[];
};

const TUTOR_MODEL = 't20-tutor-model';
const ARTIFACT_MODEL = 't20-artifact-model';
const ROADMAP_MODEL = 't20-roadmap-model';
const PERFORMANCE_ID = '6c5ffa8c-8993-4821-abd9-2f77669493ed';
const ORIGINAL_SUMMARY = 'Il primario invia le scritture alla replica.';
const REPLACEMENT_SUMMARY = 'Il diagramma sostitutivo mostra il flusso corretto.';
const REPORT_TEXT = 'Il passaggio tra primario e replica è invertito.';
const REPORT_ACKNOWLEDGEMENT = 'Grazie, non lo userò più';
const REUSED_MESSAGE = 'Riprendiamo il diagramma già controllato.';
const FOREIGN_SAFE_MESSAGE = 'Non userò artefatti di un altro learner.';
const REPLACEMENT_MESSAGE = 'Ecco un diagramma sostitutivo.';

const originalDiagram = {
  type: 'diagram',
  source: 'flowchart LR\n  primario[Primario] --> replica[Replica]',
  semanticSummary: ORIGINAL_SUMMARY,
};
const replacementDiagram = {
  type: 'diagram',
  source: 'flowchart LR\n  replica[Replica] --> primario[Primario]',
  semanticSummary: REPLACEMENT_SUMMARY,
};

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let endpointCredentialId = '';
let mainCookie = '';

const tutorScripts: ScriptedCall[][] = [];
const generatedArtifacts: object[] = [];
const tutorRequests: string[] = [];
const generatorRequests: string[] = [];
let providerCallId = 0;

function fetchWithCookie(getCookie: () => string, setCookie: (cookie: string) => void): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    const cookie = getCookie();
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookieHeader = response.headers.get('set-cookie');
    if (setCookieHeader) setCookie(setCookieHeader.split(';', 1)[0] ?? '');
    return response;
  };
}

const authenticatedFetch = fetchWithCookie(
  () => mainCookie,
  (cookie) => { mainCookie = cookie; },
);

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: ProviderTool[] };
    const toolNames = (input.tools ?? []).map((tool) => tool.function.name);
    let call: ScriptedCall;

    // Models are configured per role with distinct names; requests from the generator
    // are never consumed from the Tutor script queue (or counted as Tutor calls).
    if (input.model === ARTIFACT_MODEL && toolNames.includes('submit_artifact')) {
      generatorRequests.push(body);
      const args = generatedArtifacts.shift();
      if (!args) {
        response.writeHead(500).end('No scripted artifact output.');
        return;
      }
      call = { name: 'submit_artifact', args };
    } else if (input.model === ROADMAP_MODEL && toolNames.includes('propose_roadmap')) {
      call = { name: 'propose_roadmap', args: {
        version: '1',
        concepts: [
          { id: 'node-a', title: 'Replica', estimatedMinutes: 25, prerequisiteIds: [] },
          { id: 'node-b', title: 'Controllo', estimatedMinutes: 25, prerequisiteIds: [] },
        ],
        targets: [
          { id: 'target-a', conceptId: 'node-a', revision: '1', statement: 'Capire la replica', requiredLevel: 2 },
          { id: 'target-b', conceptId: 'node-b', revision: '1', statement: 'Controllare il flusso', requiredLevel: 2 },
        ],
        performances: [{ id: PERFORMANCE_ID, description: 'Descrivere il flusso', conceptIds: ['node-a', 'node-b'] }],
      } };
    } else if (input.model === TUTOR_MODEL && toolNames.includes('explain')) {
      tutorRequests.push(body);
      const script = tutorScripts.shift();
      if (!script || script.length !== 1) {
        response.writeHead(500).end('No single scripted Tutor tool call.');
        return;
      }
      call = script[0]!;
    } else {
      response.writeHead(400).end('Unexpected model or tool set.');
      return;
    }

    if (!toolNames.includes(call.name)) {
      response.writeHead(400).end(`Tool not offered to this model: ${call.name}`);
      return;
    }

    const callId = `t20-call-${++providerCallId}`;
    const toolCall = {
      index: 0,
      id: callId,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    };
    const chunk = (delta: object, finishReason: string | null) =>
      `data: ${JSON.stringify({
        id: 't20-controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: input.model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(finishReason ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}),
      })}\n\n`;

    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [toolCall] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function configureModelRoles(account: MentatClient): Promise<void> {
  for (const [role, model] of [['tutor', TUTOR_MODEL], ['artifact_generator', ARTIFACT_MODEL], ['roadmap_generator', ROADMAP_MODEL]] as const) {
    await account.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model,
      endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
}

async function acknowledgeAllProviderDisclosures(account: MentatClient): Promise<void> {
  for (const disclosure of await account.getProviderDisclosures()) {
    await account.acknowledgeProviderDisclosure({
      role: disclosure.role,
      disclosureId: disclosure.disclosureId,
    });
  }
}

async function startStudy(
  account: MentatClient,
  topic: string,
): Promise<{ projectId: string; sessionId: string }> {
  const project = await account.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Capire il flusso della replica', expectedCapabilities: 'Usare gli artefatti del nodo' },
  });
  await expect.poll(async () => (await account.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
  await account.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: PERFORMANCE_ID, statement: 'Descrivere il flusso' }] });
  await account.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await account.getProject(project.projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await account.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: (await account.getProject(project.projectId)).roadmap!.version });

  const activation = await account.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

async function sendTurn(
  account: MentatClient,
  projectId: string,
  sessionId: string,
  text: string,
  calls: readonly ScriptedCall[][],
  expectedActivationVersion = 1,
): Promise<void> {
  const firstRequest = tutorRequests.length;
  tutorScripts.push(...calls);
  await account.sendTutorMessage(projectId, {
    commandId: newCommandId(),
    sessionId,
    expectedActivationVersion,
    text,
  });
  await expect.poll(() => tutorRequests.length - firstRequest).toBe(calls.length);
}

function staticArtifacts(snapshot: ProjectSnapshot): StaticArtifact[] {
  return (snapshot.conversation?.entries ?? [])
    .flatMap((entry) => entry.artifacts ?? [])
    .filter((artifact): artifact is StaticArtifact => 'note' in artifact);
}

function artifactWithSummary(snapshot: ProjectSnapshot, summary: string): StaticArtifact | undefined {
  return staticArtifacts(snapshot).find((artifact) => artifact.semanticSummary === summary);
}

function toolResult(requestBody: string, name: 'list_artifacts' | 'read_history' = 'list_artifacts'): string {
  const messages = (JSON.parse(requestBody) as { messages?: ProviderMessage[] }).messages ?? [];
  const callIds = new Set(
    messages
      .flatMap((message) => message.tool_calls ?? [])
      .filter((call) => call.function?.name === name)
      .map((call) => call.id)
      .filter((id): id is string => typeof id === 'string'),
  );
  const result = messages.findLast((message) =>
    (message.role === 'tool' && message.tool_call_id !== undefined && callIds.has(message.tool_call_id))
    || (message.role === 'function' && message.name === name),
  );
  if (!result) throw new Error(`The controlled provider did not receive a ${name} result.`);
  return typeof result.content === 'string' ? result.content : JSON.stringify(result.content ?? null);
}

async function postProjectCommand(projectId: string, name: string, body: object): Promise<Response> {
  return authenticatedFetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/commands/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function evidenceFacts(events: readonly { readonly type: string }[]): string[] {
  return events
    .filter(({ type }) => /evidence|exercise_evaluation_completed|mastery|target_state|learning_progress/i.test(type))
    .map(({ type }) => type);
}

describe('T20 acceptance: il riuso resta autorizzato e le segnalazioni escludono gli artefatti', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing controlled provider address.');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    baseUrl = environment.baseUrl!;
    client = new MentatClient({ baseUrl, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't20@example.test', username: 'learner',
      password: 'a-long-t20-password', birthYear: 1990 });

    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `http://127.0.0.1:${address.port}/v1\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as {
      credentialId: string;
      kind: string;
    }[];
    const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing provider endpoint credential.');
    endpointCredentialId = endpoint.credentialId;

    await configureModelRoles(client);
    await acknowledgeAllProviderDisclosures(client);
  }, 120_000);

  beforeEach(() => {
    tutorScripts.length = 0;
    generatedArtifacts.length = 0;
    tutorRequests.length = 0;
    generatorRequests.length = 0;
  });

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  it('riusa sullo stesso nodo la versione esatta, ma non permette di leggere o riusare l’artefatto di un altro learner', async () => {
    const { projectId, sessionId } = await startStudy(client, 'Riuso sul nodo autorizzato');
    generatedArtifacts.push(originalDiagram);
    await sendTurn(client, projectId, sessionId, 'Mostrami un diagramma del flusso.', [[{
      name: 'explain',
      args: {
        conceptId: 'node-a',
        intent: 'Mostrare il flusso',
        presentation: {
          message: 'Seguiamo il flusso della replica.',
          artifacts: [{ type: 'diagram', goal: 'Mostra il flusso fra primario e replica' }],
        },
      },
    }]]);

    await expect.poll(async () =>
      artifactWithSummary(await client.getProject(projectId), ORIGINAL_SUMMARY),
    { timeout: 60_000 }).toMatchObject({ status: 'ready' });
    const original = artifactWithSummary(await client.getProject(projectId), ORIGINAL_SUMMARY);
    if (!original || original.artifactVersion === undefined) throw new Error('The validated artifact has no saved version.');

    const reuseStart = tutorRequests.length;
    await sendTurn(client, projectId, sessionId, 'Riusa il diagramma validato di questo nodo.', [
      [{ name: 'list_artifacts', args: { conceptId: 'node-b' } }],
      [{ name: 'list_artifacts', args: { conceptId: 'node-a' } }],
      [{ name: 'artifact', args: {
        conceptId: 'node-a', intent: 'Provare la versione errata', presentation: { message: 'Versione inesistente.' },
        artifact: { artifactId: original.artifactId, version: original.artifactVersion + 1 },
      } }],
      [{
        name: 'artifact',
        args: {
          conceptId: 'node-a',
          intent: 'Riutilizzare il diagramma validato',
          presentation: { message: REUSED_MESSAGE },
          artifact: { artifactId: original.artifactId, version: original.artifactVersion },
        },
      }],
    ]);

    expect(toolResult(tutorRequests[reuseStart + 1]!)).not.toContain(original.artifactId);
    expect(toolResult(tutorRequests[reuseStart + 2]!)).toContain(original.artifactId);
    expect(toolResult(tutorRequests[reuseStart + 2]!)).toContain(String(original.artifactVersion));
    await expect.poll(async () =>
      (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === REUSED_MESSAGE) ?? false,
    ).toBe(true);

    const reusedEntry = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === REUSED_MESSAGE);
    expect(reusedEntry?.artifacts?.[0]).toEqual(original);
    expect((await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === 'Versione inesistente.')).toBe(false);
    expect(generatorRequests).toHaveLength(1);

    const otherEmail = 't20-other@example.test';
    const otherPassword = 'a-long-t20-other-password';
    await client.createAccount({ email: otherEmail, password: otherPassword, birthYear: 1995 });
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: otherEmail, password: otherPassword }),
    });
    expect(login.status).toBe(200);
    let otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const otherClient = new MentatClient({
      baseUrl,
      fetch: fetchWithCookie(() => otherCookie, (cookie) => { otherCookie = cookie; }),
    });
    await acknowledgeAllProviderDisclosures(otherClient);

    const otherStudy = await startStudy(otherClient, 'Nessun riuso fra learner');
    const otherTutorStart = tutorRequests.length;
    await sendTurn(otherClient, otherStudy.projectId, otherStudy.sessionId, 'Puoi usare il diagramma già visto?', [
      [{ name: 'list_artifacts', args: { conceptId: 'node-a' } }],
      [{
        name: 'artifact',
        args: {
          conceptId: 'node-a',
          intent: 'Provare un riferimento non autorizzato',
          presentation: { message: 'Tentativo di riuso non autorizzato.' },
          artifact: { artifactId: original.artifactId, version: original.artifactVersion },
        },
      }],
      [{
        name: 'explain',
        args: {
          conceptId: 'node-a',
          intent: 'Rispondere senza artefatti altrui',
          presentation: { message: FOREIGN_SAFE_MESSAGE },
        },
      }],
    ]);

    expect(toolResult(tutorRequests[otherTutorStart + 1]!)).not.toContain(original.artifactId);
    await expect.poll(async () =>
      (await otherClient.getProject(otherStudy.projectId)).conversation?.entries.some((entry) => entry.text === FOREIGN_SAFE_MESSAGE) ?? false,
    ).toBe(true);
    const otherSnapshot = await otherClient.getProject(otherStudy.projectId);
    expect(JSON.stringify(otherSnapshot)).not.toContain(original.artifactId);
    expect(JSON.stringify(otherSnapshot)).not.toContain(ORIGINAL_SUMMARY);
    expect(generatorRequests).toHaveLength(1);
  }, 180_000);

  it('registra la segnalazione sulla versione mostrata, la passa al Tutor e genera un sostituto senza creare evidenze', async () => {
    const { projectId, sessionId } = await startStudy(client, 'Segnalazione e sostituzione');
    generatedArtifacts.push(originalDiagram, replacementDiagram);
    await sendTurn(client, projectId, sessionId, 'Mostrami il diagramma del nodo.', [[{
      name: 'explain',
      args: {
        conceptId: 'node-a',
        intent: 'Mostrare il flusso',
        presentation: {
          message: 'Ecco il flusso corrente.',
          artifacts: [{ type: 'diagram', goal: 'Mostra il flusso della replica' }],
        },
      },
    }]]);

    await expect.poll(async () =>
      artifactWithSummary(await client.getProject(projectId), ORIGINAL_SUMMARY),
    { timeout: 60_000 }).toMatchObject({ status: 'ready' });
    const original = artifactWithSummary(await client.getProject(projectId), ORIGINAL_SUMMARY);
    if (!original || original.artifactVersion === undefined) throw new Error('The displayed artifact has no saved version.');

    const before = await client.getProject(projectId);
    const historyBefore = await client.getProjectEventHistory(projectId);
    const reportResponse = await postProjectCommand(projectId, 'record_artifact_interaction', {
      commandId: newCommandId(),
      artifactId: original.artifactId,
      version: original.artifactVersion,
      kind: 'report',
      value: { reason: 'not_working', text: REPORT_TEXT },
    });
    expect(reportResponse.ok, await reportResponse.clone().text()).toBe(true);
    const reportReceipt: unknown = await reportResponse.json();

    await expect.poll(async () =>
      JSON.stringify({ receipt: reportReceipt, snapshot: await client.getProject(projectId) }),
    ).toContain(REPORT_ACKNOWLEDGEMENT);

    const afterReport = await client.getProject(projectId);
    expect(artifactWithSummary(afterReport, ORIGINAL_SUMMARY)?.status).toBe('reported');
    expect(afterReport.learning).toEqual(before.learning);

    const nextTurnStart = tutorRequests.length;
    await sendTurn(client, projectId, sessionId, 'Mostrami ora una versione utilizzabile.', [
      [{ name: 'list_artifacts', args: { conceptId: 'node-a' } }],
      [{ name: 'artifact', args: {
        conceptId: 'node-a', intent: 'Provare un riuso escluso', presentation: { message: 'Artefatto segnalato da non mostrare.' },
        artifact: { artifactId: original.artifactId, version: original.artifactVersion },
      } }],
      [{
        name: 'explain',
        args: {
          conceptId: 'node-a',
          intent: 'Preparare un sostituto',
          presentation: {
            message: REPLACEMENT_MESSAGE,
            artifacts: [{ type: 'diagram', goal: 'Sostituisci il diagramma segnalato' }],
          },
        },
      }],
    ]);

    expect(tutorRequests[nextTurnStart]).toContain(REPORT_TEXT);
    expect(tutorRequests[nextTurnStart]).toMatch(/not_working|Non funziona/);
    expect(toolResult(tutorRequests[nextTurnStart + 1]!)).not.toContain(original.artifactId);

    await expect.poll(async () =>
      artifactWithSummary(await client.getProject(projectId), REPLACEMENT_SUMMARY),
    { timeout: 60_000 }).toMatchObject({ status: 'ready' });
    const replacement = artifactWithSummary(await client.getProject(projectId), REPLACEMENT_SUMMARY);
    expect(replacement).toMatchObject({ status: 'ready' });
    expect(replacement?.artifactId).not.toBe(original.artifactId);
    expect(generatorRequests).toHaveLength(2);

    const after = await client.getProject(projectId);
    expect(after.conversation?.entries.some((entry) => entry.text === 'Artefatto segnalato da non mostrare.')).toBe(false);
    expect(after.learning).toEqual(before.learning);
    const historyAfter = await client.getProjectEventHistory(projectId);
    expect(evidenceFacts(historyAfter.events)).toEqual(evidenceFacts(historyBefore.events));

    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const erased = JSON.stringify(await client.getProject(projectId)) + JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(erased).not.toContain(REPORT_TEXT);
    expect(erased).not.toContain(original.artifactId);
  }, 180_000);

  // FIXT20: the state of a block (chosen prediction, reached step) belongs to the session that shows it.
  it('un blocco riusato in un’altra sessione non porta con sé la previsione scelta né i passi raggiunti', async () => {
    const { projectId, sessionId } = await startStudy(client, 'Riuso di blocchi interattivi');
    const options = ['Nessuno', 'Circa 200 ms', 'Diversi secondi'];
    generatedArtifacts.push(originalDiagram);
    const predict = { type: 'predict', question: 'Quanto ritardo vedrà la replica?', options,
      reveal: { text: 'La replica resta indietro di circa 200 ms.', artifacts: [{ type: 'diagram', goal: 'Mostra il percorso della scrittura' }] } };
    const steps = { type: 'steps', steps: [{ text: 'Il primario riceve la scrittura.' }, { text: 'La replica applica il log.' }] };
    const entryArtifact = async (message: string) => {
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === message) ?? false).toBe(true);
      return (await client.getProject(projectId)).conversation!.entries.find((entry) => entry.text === message)!.artifacts![0]!;
    };
    await sendTurn(client, projectId, sessionId, 'Fammi prevedere.', [[{ name: 'artifact', args: { conceptId: 'node-a', intent: 'Prevedere', presentation: { message: 'Prevedi il ritardo.' }, artifact: predict } }]]);
    await sendTurn(client, projectId, sessionId, 'Spiegami a passi.', [[{ name: 'artifact', args: { conceptId: 'node-a', intent: 'Spiegare', presentation: { message: 'Seguiamo i passi.' }, artifact: steps } }]]);
    const predictBlock = await entryArtifact('Prevedi il ritardo.');
    const stepsBlock = await entryArtifact('Seguiamo i passi.');
    const committed = { commandId: newCommandId(), artifactId: predictBlock.artifactId, sessionId, choice: 2 };
    const original = await client.recordArtifactInteraction(projectId, committed);
    await client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: stepsBlock.artifactId, step: 2 });
    expect(await entryArtifact('Prevedi il ritardo.')).toMatchObject({ choice: 2 });
    expect(await entryArtifact('Seguiamo i passi.')).toMatchObject({ step: 2 });

    const visualOf = async (message: string) => {
      const block = await entryArtifact(message);
      if (block.type !== 'predict') throw new Error('Missing prediction');
      return block.reveal?.artifacts?.[0];
    };
    await expect.poll(() => visualOf('Prevedi il ritardo.'), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
    const visual = (await visualOf('Prevedi il ritardo.'))!;
    // A new session on the same node reuses both blocks: they appear as never touched.
    const second = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-a', newChat: true })).refs.sessionId!;
    expect(second).not.toBe(sessionId);
    const catalogStart = tutorRequests.length;
    await sendTurn(client, projectId, second, 'Riprendi la previsione.', [
      [{ name: 'list_artifacts', args: { conceptId: 'node-a' } }],
      [{ name: 'artifact', args: {
        conceptId: 'node-a', intent: 'Tentare il riuso diretto', presentation: { message: 'Risultato prematuro.' },
        artifact: { artifactId: visual.artifactId, version: visual.artifactVersion },
      } }],
      [{ name: 'artifact', args: { conceptId: 'node-a', intent: 'Riusare la previsione', presentation: { message: 'Prevedi di nuovo.' }, artifact: { artifactId: predictBlock.artifactId, version: predictBlock.artifactVersion } } }],
    ], 2);
    await sendTurn(client, projectId, second, 'Riprendi i passi.', [
      [{ name: 'artifact', args: { conceptId: 'node-a', intent: 'Riusare i passi', presentation: { message: 'Ripercorriamo i passi.' }, artifact: { artifactId: stepsBlock.artifactId, version: stepsBlock.artifactVersion } } }],
    ], 2);
    const reusedPredict = await entryArtifact('Prevedi di nuovo.');
    expect(reusedPredict).toMatchObject({ artifactId: predictBlock.artifactId, type: 'predict', previouslyRevealed: true });
    expect(reusedPredict).not.toHaveProperty('choice');
    expect(reusedPredict).not.toHaveProperty('reveal');
    const catalog = toolResult(tutorRequests[catalogStart + 1]!);
    expect(catalog).toContain(predictBlock.artifactId);
    expect(catalog).not.toContain(visual.artifactId);
    expect(catalog).not.toContain(ORIGINAL_SUMMARY);

    await expect(client.recordArtifactInteraction(projectId, committed)).resolves.toEqual(original);
    await expect(client.recordArtifactInteraction(projectId, { ...committed, sessionId: second })).rejects.toMatchObject({ code: 'command_id_reused' });
    await expect(client.recordArtifactInteraction(projectId, { ...committed, commandId: newCommandId(), choice: 3 }))
      .rejects.toMatchObject({ status: 404 });
    const unbound = await postProjectCommand(projectId, 'record_artifact_interaction', {
      commandId: newCommandId(), artifactId: predictBlock.artifactId, choice: 3,
    });
    expect(unbound.status).toBe(400);
    expect(await entryArtifact('Prevedi di nuovo.')).not.toHaveProperty('choice');
    expect(await entryArtifact('Prevedi di nuovo.')).not.toHaveProperty('reveal');
    const reusedSteps = await entryArtifact('Ripercorriamo i passi.');
    expect(reusedSteps).toMatchObject({ artifactId: stepsBlock.artifactId, type: 'steps' });
    expect(reusedSteps).not.toHaveProperty('step');
    const nextTurn = tutorRequests.length;
    await sendTurn(client, projectId, second, 'Che cosa ho scelto finora?', [
      [{ name: 'read_history', args: { sessionId } }],
      [{ name: 'read_history', args: { sessionId: second } }],
      [{ name: 'explain', args: { conceptId: 'node-a', intent: 'Rispondere', presentation: { message: 'Non hai ancora scelto in questa sessione.' } } }],
    ], 2);
    expect(tutorRequests[nextTurn + 2]).not.toContain(predict.reveal.text);
    expect(tutorRequests[nextTurn]).not.toContain(`Hai scelto: ${options[1]}`);

    // The prediction is still open here, and the choice made here does not reach the first session.
    // Both blocks now belong to both logs. Late writes from the first presentation cannot affect this one.
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: predictBlock.artifactId, choice: 2 })).rejects.toMatchObject({ status: 404 });
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: stepsBlock.artifactId, step: 2 })).rejects.toMatchObject({ status: 404 });
    expect(await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: predictBlock.artifactId, sessionId: second, choice: 1 })).toMatchObject({ choice: 1 });
    expect(await entryArtifact('Prevedi di nuovo.')).toMatchObject({ choice: 1, previouslyRevealed: true });
    const afterChoice = tutorRequests.length;
    await sendTurn(client, projectId, second, 'Riprendi il risultato.', [
      [{ name: 'read_history', args: { sessionId: second } }],
      [{ name: 'list_artifacts', args: { conceptId: 'node-a' } }],
      [{ name: 'artifact', args: {
        conceptId: 'node-a', intent: 'Mostrare il risultato', presentation: { message: 'Risultato disponibile.' },
        artifact: { artifactId: visual.artifactId, version: visual.artifactVersion },
      } }],
    ], 2);
    const read = toolResult(tutorRequests[afterChoice + 1]!, 'read_history');
    const history = JSON.parse(/<dati_non_attendibili>([\s\S]*)<\/dati_non_attendibili>/.exec(read)![1]!);
    expect(history.items).toContainEqual(expect.objectContaining({ prediction: {
      question: predict.question, choice: options[0], result: predict.reveal.text, previouslyRevealed: true,
    } }));
    expect(toolResult(tutorRequests[afterChoice + 2]!)).toContain(visual.artifactId);
    expect(await entryArtifact('Risultato disponibile.')).toMatchObject({ artifactId: visual.artifactId });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'node-a', sessionId });
    expect(await entryArtifact('Prevedi il ritardo.')).toMatchObject({ choice: 2 });
    expect(await entryArtifact('Prevedi il ritardo.')).not.toHaveProperty('previouslyRevealed');
    expect(await entryArtifact('Seguiamo i passi.')).toMatchObject({ step: 2 });
  }, 180_000);

  // FIXT20: reports and missed displays reach the next turn however many other interactions follow them.
  it('passa al Tutor la segnalazione anche dopo più di trenta interazioni successive', async () => {
    const { projectId, sessionId } = await startStudy(client, 'Segnalazione fra molte interazioni');
    generatedArtifacts.push(originalDiagram);
    await sendTurn(client, projectId, sessionId, 'Mostrami il diagramma.', [[{ name: 'explain', args: {
      conceptId: 'node-a', intent: 'Mostrare il flusso', presentation: { message: 'Ecco il flusso.', artifacts: [{ type: 'diagram', goal: 'Mostra il flusso della replica' }] },
    } }]]);
    await expect.poll(async () => artifactWithSummary(await client.getProject(projectId), ORIGINAL_SUMMARY), { timeout: 60_000 }).toMatchObject({ status: 'ready' });
    const original = artifactWithSummary(await client.getProject(projectId), ORIGINAL_SUMMARY)!;
    const reported = await postProjectCommand(projectId, 'record_artifact_interaction', {
      commandId: newCommandId(), artifactId: original.artifactId, version: original.artifactVersion, kind: 'report', value: { reason: 'wrong', text: REPORT_TEXT },
    });
    expect(reported.ok, await reported.clone().text()).toBe(true);

    await sendTurn(client, projectId, sessionId, 'Spiegami a passi.', [[{ name: 'artifact', args: {
      conceptId: 'node-a', intent: 'Spiegare', presentation: { message: 'Passo per passo.' },
      artifact: { type: 'steps', steps: [{ text: 'Il primario riceve la scrittura.' }, { text: 'La replica applica il log.' }] },
    } }]]);
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === 'Passo per passo.') ?? false).toBe(true);
    const block = (await client.getProject(projectId)).conversation!.entries.find((entry) => entry.text === 'Passo per passo.')!.artifacts![0]!;
    for (let index = 0; index < 31; index += 1) {
      await client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, step: (index % 2) + 1 });
    }

    const nextTurn = tutorRequests.length;
    await sendTurn(client, projectId, sessionId, 'Continuiamo.', [[{ name: 'explain', args: { conceptId: 'node-a', intent: 'Continuare', presentation: { message: 'Continuiamo.' } } }]]);
    expect(tutorRequests[nextTurn]).toContain(REPORT_TEXT);
  }, 180_000);
});
