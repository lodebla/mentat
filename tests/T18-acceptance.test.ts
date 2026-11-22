// Acceptance test scritto dall'orchestratore PRIMA dell'implementazione di T18.
// Solo API pubblica (SDK, comandi HTTP, snapshot e cronologia eventi); il provider locale controlla le tool call del modello.
// L'implementer può adattare il test senza indebolirne il comportamento, annotando le modifiche.
//
// Ipotesi da adattare (e annotare): `next_node` usa POST /api/projects/:id/commands/next_node con
// `{ commandId, expectedActivationVersion }`, restituisce una ricevuta completata idempotente ed emette
// `next_node_requested`. `next` accettato emette `next_step_proposed`, con `data.reason` e
// `data.proposal: { kind: 'recommended_nodes', nodes: [{ conceptId, access }] }`. Il piano review usa
// `GET /api/review-plan` e `projects[].items[]`, come ipotizzato da V03.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type NextNodeCommand = { commandId: string; expectedActivationVersion: number };
type NextStepProposalEvent = {
  type: 'next_step_proposed';
  data: {
    reason: string;
    proposal: {
      kind: string;
      nodes: { conceptId: string; access: string }[];
    };
  };
};

const ROADMAP_MODEL = 't18-roadmap-model';
const TUTOR_MODEL = 't18-tutor-model';
const performanceId = crypto.randomUUID();
const tutorScript: ScriptedCall[] = [];
const tutorRequests: string[] = [];
let environment: TestEnvironment;
let server: Server | undefined;
let client: MentatClient;
let cookie = '';

const roadmap = {
  version: '1',
  concepts: [
    { id: 'node-a', title: 'Join di base', estimatedMinutes: 20, prerequisiteIds: [] },
    { id: 'node-b', title: 'Join avanzate', estimatedMinutes: 25, prerequisiteIds: [] },
  ],
  targets: [
    { id: 'target-a', conceptId: 'node-a', revision: '1', statement: 'Spiegare una join di base', requiredLevel: 2 },
    { id: 'target-b', conceptId: 'node-b', revision: '1', statement: 'Spiegare una join avanzata', requiredLevel: 2 },
  ],
  performances: [{ id: performanceId, description: 'Scrivere query SQL', conceptIds: ['node-a', 'node-b'] }],
};

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string };
    let call: ScriptedCall | undefined;
    if (input.model === ROADMAP_MODEL) {
      call = { name: 'propose_roadmap', args: roadmap };
    } else if (input.model === TUTOR_MODEL) {
      tutorRequests.push(body);
      call = tutorScript.shift();
    }

    if (!call) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `Unexpected model or empty tutor script: ${input.model}` } }));
      return;
    }

    const toolCall = {
      index: 0,
      id: 'call-1',
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    };
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: input.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;

    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [toolCall] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function requestNextNode(projectId: string, command: NextNodeCommand): Promise<Response> {
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${encodeURIComponent(projectId)}/commands/next_node`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(command),
  });
}

describe('T18 acceptance: il codice decide il passo successivo e «Prossimo nodo» non altera la padronanza', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Il provider controllato non è in ascolto.');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 't18@example.test',
      password: 'a-long-t18-password',
      birthYear: 1990,
    });
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `http://127.0.0.1:${address.port}/v1\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as {
      credentialId: string;
      kind: string;
    }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')?.credentialId;
    if (!endpointCredentialId) throw new Error('Credenziale endpoint del provider assente.');

    for (const [role, model] of [
      ['roadmap_generator', ROADMAP_MODEL],
      ['tutor', TUTOR_MODEL],
    ] as const) {
      await client.configureModel({
        role,
        provider: 'openai-compatible',
        api: 'openai-completions',
        accessMode: 'local',
        model,
        endpointCredentialId,
        apiKeyCredentialId: null,
        parameters: {},
      });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  async function study(topic: string): Promise<{ projectId: string; sessionId: string }> {
    const created = await client.createProject({
      commandId: newCommandId(),
      topic,
      goal: { expectedKnowledge: 'Join SQL', expectedCapabilities: 'Scrivere query SQL' },
    });
    const projectId = created.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, {
      commandId: newCommandId(),
      expectedVersion: 0,
      performances: [{ id: performanceId, statement: 'Scrivere query SQL' }],
    });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    const proposed = await client.getProject(projectId);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    const activation = await client.activateSession(projectId, {
      commandId: newCommandId(),
      expectedActivationVersion: 0,
      nodeId: 'node-a',
    });
    return { projectId, sessionId: activation.refs.sessionId! };
  }

  it('registra «Prossimo nodo» una volta, rifiuta una versione obsoleta e lascia attiva la sessione senza progresso', async () => {
    const { projectId, sessionId } = await study('Comando Prossimo nodo');
    const before: ProjectSnapshot = await client.getProject(projectId);
    expect(before.focus.activationVersion).toBeGreaterThan(0);
    expect(before.focus.availability.every(({ learnedTargetCount }) => learnedTargetCount === 0)).toBe(true);

    const command: NextNodeCommand = {
      commandId: newCommandId(),
      expectedActivationVersion: before.focus.activationVersion,
    };
    const firstResponse = await requestNextNode(projectId, command);
    expect(firstResponse.status).toBe(200);
    const receipt = await firstResponse.json() as {
      status: string;
      commandId: string;
      projectId: string;
      seq: number;
    };
    expect(receipt).toMatchObject({ status: 'completed', commandId: command.commandId, projectId });

    const replayResponse = await requestNextNode(projectId, command);
    expect(replayResponse.status).toBe(firstResponse.status);
    expect(await replayResponse.json()).toEqual(receipt);

    const staleCommand: NextNodeCommand = {
      commandId: newCommandId(),
      expectedActivationVersion: before.focus.activationVersion - 1,
    };
    const staleResponse = await requestNextNode(projectId, staleCommand);
    expect(staleResponse.status).toBe(409);
    const staleError = await staleResponse.json();

    const staleReplay = await requestNextNode(projectId, staleCommand);
    expect(staleReplay.status).toBe(409);
    expect(await staleReplay.json()).toEqual(staleError);

    const after: ProjectSnapshot = await client.getProject(projectId);
    expect(after.focus.activationVersion).toBe(before.focus.activationVersion);
    expect(after.focus.activeSessionId).toBe(sessionId);
    expect(after.focus.sessions.find(({ sessionId: id }) => id === sessionId)).toMatchObject({
      sessionId,
      nodeId: 'node-a',
      status: 'active',
    });
    expect(after.focus.availability).toEqual(before.focus.availability);
    expect(after.learning ?? null).toEqual(before.learning ?? null);

    const events = (await client.getProjectEventHistory(projectId, undefined, 100)).events;
    const nextNodeEvents = events.filter((event) => String(event.type) === 'next_node_requested');
    expect(nextNodeEvents).toHaveLength(1);
    expect(nextNodeEvents[0]).toMatchObject({ causedBy: command.commandId });
    expect(events.some((event) => event.causedBy === staleCommand.commandId)).toBe(false);
  }, 180_000);

  it('rifiuta un `learner_request` inventato e, senza review in scadenza, propone il nodo raccomandato dal codice', async () => {
    const { projectId, sessionId } = await study('Fine attività');
    const planResponse = await authenticatedFetch(`${environment.baseUrl}/api/review-plan`);
    expect(planResponse.status).toBe(200);
    const plan = await planResponse.json() as { projects: { projectId: string; items: unknown[] }[] };
    expect(plan.projects.flatMap(({ items }) => items)).toHaveLength(0);

    const before: ProjectSnapshot = await client.getProject(projectId);
    const firstTutorRequest = tutorRequests.length;
    tutorScript.push(
      { name: 'next', args: { reason: 'learner_request' } },
      { name: 'next', args: { reason: 'objective_met' } },
    );
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(),
      sessionId,
      expectedActivationVersion: before.focus.activationVersion,
      text: 'Puoi spiegarmi meglio come funziona una join?',
    });

    await expect.poll(() => tutorRequests.length - firstTutorRequest, { timeout: 60_000 }).toBe(2);
    expect(tutorRequests[firstTutorRequest + 1]).toMatch(/non ha chiesto|next_without_request/i);
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    await expect.poll(async () => {
      const history = await client.getProjectEventHistory(projectId, undefined, 100);
      return history.events.filter((event) => String(event.type) === 'next_step_proposed').length;
    }, { timeout: 30_000 }).toBe(1);

    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const proposals = history.events.filter((event) => String(event.type) === 'next_step_proposed');
    expect(proposals).toHaveLength(1);
    const proposal = proposals[0] as unknown as NextStepProposalEvent;
    expect(proposal.data).toMatchObject({
      reason: 'objective_met',
      proposal: {
        kind: 'recommended_nodes',
        nodes: [{ conceptId: 'node-b', access: 'recommendation' }],
      },
    });
    expect(proposal.data.proposal.nodes.map(({ conceptId }) => conceptId)).toEqual(['node-b']);

    const after: ProjectSnapshot = await client.getProject(projectId);
    expect(after.focus.activeSessionId).toBe(sessionId);
    expect(after.focus.availability).toEqual(before.focus.availability);
    expect(after.learning ?? null).toEqual(before.learning ?? null);
    const published = JSON.stringify(after) + JSON.stringify(history.events);
    expect(published).not.toContain('"reason":"learner_request"');
    expect(published).not.toContain('next_without_request');
  }, 180_000);
});
