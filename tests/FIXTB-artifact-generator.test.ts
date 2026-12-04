// FIXTB: regression tests for the artifact generator review (tutor-B findings 1-4): disclosure before the first send,
// recovery of an output received before a restart, classification and waiting, technical retention of the raw outputs.
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { StaticArtifact } from '../packages/contract/src/index';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { applyTechnicalRetention, createDatabase } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const TUTOR_MODEL = 'tutor-a';
const GENERATOR_MODEL = 'gen-b';
const validDiagram = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' };
const invalidDiagram = (sentinel: string) => ({ type: 'diagram', source: 'flowchart LR\n  a[Primario] --> b[Replica]\n  click a "https://example.test/tracking"', semanticSummary: sentinel });

/** One scripted answer of the generator: an HTTP error, or a diagram; optionally held until `gate` resolves. */
type GeneratorStep = { status: number; headers?: Record<string, string> } | { output: object; gate?: Promise<void> };
let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
const requestsByModel: Record<string, { body: string; at: number }[]> = { [TUTOR_MODEL]: [], [GENERATOR_MODEL]: [] };
/**
 * Scripted answers belong to the sentinel goal of one test (the Tutor's by the learner's message, the generator's by the requested goal),
 * so that a late request of another test consumes none of them.
 */
const tutorScripts = new Map<string, object>();
const generatorPlans = new Map<string, GeneratorStep[]>();
let onGeneratorRequest: ((index: number) => Promise<void>) | undefined;

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const model = (JSON.parse(body) as { model: string }).model;
    (requestsByModel[model] ??= []).push({ body, at: Date.now() });
    const generator = model === GENERATOR_MODEL;
    let call: { name: string; args: object };
    if (generator) {
      await onGeneratorRequest?.(requestsByModel[GENERATOR_MODEL]!.length - 1);
      const goal = [...generatorPlans.keys()].find((key) => body.includes(key));
      const step = (goal === undefined ? undefined : generatorPlans.get(goal)?.shift()) ?? { output: validDiagram };
      if ('status' in step) {
        response.writeHead(step.status, { 'content-type': 'application/json', ...step.headers });
        response.end(JSON.stringify({ error: { message: `controlled ${step.status}`, type: 'controlled' } }));
        return;
      }
      await step.gate;
      call = { name: 'submit_artifact', args: step.output };
    } else {
      const goal = [...tutorScripts.keys()].find((key) => body.includes(`Mostrami ${key}`));
      const scripted = goal === undefined ? undefined : tutorScripts.get(goal);
      if (goal !== undefined) tutorScripts.delete(goal);
      call = (scripted ?? { name: 'ask', args: { conceptId: 'node-a', intent: 'Check', presentation: { message: 'Che cosa succede?' }, response: { kind: 'free_text' } } }) as typeof call;
    }
    const chunk = (payload: object) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model, ...payload })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] }));
    response.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } }));
    response.end('data: [DONE]\n\n');
  });
});

async function waitForEvent(projectId: string, after: number, name: string): Promise<void> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${name}`)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Event stream closed before ${name}: ${transcript}`);
      transcript += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
  await waitForEvent(creation.projectId, creation.seq, 'project_created');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: creation.projectId, sessionId: activation.refs.sessionId! };
}

/** The learner asks; the Tutor answers with an explanation that requests a diagram for `goal`. */
async function askForDiagram(projectId: string, sessionId: string, goal: string): Promise<void> {
  tutorScripts.set(goal, { name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message: `Spiegazione per ${goal}.`, artifacts: [{ type: 'diagram', goal }] } } });
  const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: `Mostrami ${goal}` });
  await waitForEvent(projectId, receipt.seq, 'conversation_updated');
}

const isStaticArtifact = (artifact: { type: string }): artifact is StaticArtifact => artifact.type === 'diagram' || artifact.type === 'chart' || artifact.type === 'interactive_chart';
const artifactsOf = async (projectId: string): Promise<StaticArtifact[]> => ((await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []) ?? []).filter(isStaticArtifact);
const generatorRequestsFor = (sentinel: string) => requestsByModel[GENERATOR_MODEL]!.filter((entry) => entry.body.includes(sentinel));
/** Polls until `read` returns a value (`expect.poll` hands back no value); the awaited facts are server-side jobs. */
const eventually = <T>(read: () => Promise<T | undefined>, timeout = 90_000): Promise<T> => vi.waitFor(async () => {
  const value = await read();
  if (value === undefined) throw new Error('Condition not reached.');
  return value;
}, { timeout, interval: 250 });

function connect() {
  baseUrl = environment.baseUrl ?? '';
  client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
}

describe('FIXTB: the artifact generator is a provider role of its own', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 'fixtb-generator@example.test', password: 'a-fixtb-generator-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    connect();
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    // Two distinct configurations: the Tutor model and the generator model are different roles with different disclosures.
    for (const [role, model] of [['tutor', TUTOR_MODEL], ['artifact_generator', GENERATOR_MODEL]] as const) {
      await client.configureModel({ role: role as 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    // Only the Tutor's information is acknowledged: the generator's is a separate acknowledgement.
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor');
    if (!disclosure) throw new Error('Missing tutor disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('sends nothing to the generator until its own disclosure is acknowledged, then generates once', async () => {
    const { projectId, sessionId } = await startStudy('Generator disclosure');
    const first = 'SENTINEL_GOAL_BEFORE_ACKNOWLEDGEMENT';
    await askForDiagram(projectId, sessionId, first);
    const waiting = await eventually(async () => (await artifactsOf(projectId)).find((artifact) => artifact.status === 'fallback'));
    expect(waiting).toMatchObject({ status: 'fallback', requires: 'provider_disclosure' });
    expect(waiting.note).toContain('informativa');
    expect(requestsByModel[TUTOR_MODEL]!.length).toBeGreaterThan(0);
    expect(generatorRequestsFor(first)).toHaveLength(0);
    expect(requestsByModel[GENERATOR_MODEL]).toHaveLength(0);

    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'artifact_generator');
    if (!disclosure) throw new Error('Missing generator disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const second = 'SENTINEL_GOAL_AFTER_ACKNOWLEDGEMENT';
    await askForDiagram(projectId, sessionId, second);
    await eventually(async () => (await artifactsOf(projectId)).find((artifact) => artifact.status === 'ready'));
    expect(generatorRequestsFor(second)).toHaveLength(1);
    expect(generatorRequestsFor(first)).toHaveLength(0);
  }, 180_000);

  describe('after the acknowledgement', () => {
    it('publishes an output received before a restart, without a second call, even as the third attempt', async () => {
      const goal = 'SENTINEL_RECOVER_THIRD_ATTEMPT';
      const { projectId, sessionId } = await startStudy('Recover received output');
      const database = createDatabase(environment.databaseUrl);
      const lock = await database.pool.connect();
      generatorPlans.set(goal, [{ output: invalidDiagram('invalid one') }, { output: invalidDiagram('invalid two') }, { output: validDiagram }]);
      // The third answer arrives while the project is locked: its commit cannot happen before the restart.
      onGeneratorRequest = async (index) => {
        if (index !== requestsByModel[GENERATOR_MODEL]!.length - 1 || generatorRequestsFor(goal).length !== 3) return;
        await lock.query('BEGIN');
        await lock.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
      };
      try {
        await askForDiagram(projectId, sessionId, goal);
        const artifactId = (await eventually(async () => (await artifactsOf(projectId))[0]))?.artifactId;
        await eventually(async () => (await database.pool.query('SELECT 1 FROM provider_attempts WHERE artifact_id=$1 AND validation=\'accepted\' AND raw_output IS NOT NULL', [artifactId])).rowCount ? true : undefined);
        await environment.killWorkers();
        await lock.query('COMMIT');
        onGeneratorRequest = undefined;
        await environment.startWorker();
        const ready = await eventually(async () => (await artifactsOf(projectId)).find((artifact) => artifact.status === 'ready'));
        expect(ready.semanticSummary).toBe(validDiagram.semanticSummary);
        expect(generatorRequestsFor(goal)).toHaveLength(3);
        expect((await database.pool.query('SELECT count(*)::int AS n FROM provider_attempts WHERE artifact_id=$1', [artifactId])).rows[0]).toEqual({ n: 3 });
      } finally {
        onGeneratorRequest = undefined;
        generatorPlans.delete(goal);
        await lock.query('ROLLBACK').catch(() => undefined);
        lock.release();
        await database.pool.end();
      }
    }, 240_000);

    it('counts a request that was sent and never answered before a restart as uncertain, and goes on', async () => {
      const goal = 'SENTINEL_RECOVER_SENDING';
      const { projectId, sessionId } = await startStudy('Recover sending attempt');
      const database = createDatabase(environment.databaseUrl);
      const held = Promise.withResolvers<void>();
      generatorPlans.set(goal, [{ output: validDiagram, gate: held.promise }, { output: validDiagram }]);
      try {
        await askForDiagram(projectId, sessionId, goal);
        const artifactId = (await eventually(async () => (await artifactsOf(projectId))[0]))?.artifactId;
        await eventually(async () => (await database.pool.query('SELECT 1 FROM provider_attempts WHERE artifact_id=$1 AND status=\'sending\'', [artifactId])).rowCount ? true : undefined);
        // «sending» is stored just before the request leaves: wait until the provider holds it, or the restart's request would take the held answer.
        await eventually(async () => generatorRequestsFor(goal).length >= 1 ? true : undefined);
        await environment.killWorkers();
        await environment.startWorker();
        await eventually(async () => (await artifactsOf(projectId)).find((artifact) => artifact.status === 'ready'));
        const attempts = (await database.pool.query('SELECT attempt_number, attempt_class, validation FROM provider_attempts WHERE artifact_id=$1 ORDER BY attempt_number', [artifactId])).rows;
        expect(attempts).toEqual([
          { attempt_number: 1, attempt_class: 'uncertain', validation: null },
          { attempt_number: 2, attempt_class: 'received', validation: 'accepted' },
        ]);
        expect(generatorRequestsFor(goal)).toHaveLength(2);
      } finally {
        held.resolve();
        generatorPlans.delete(goal);
        await database.pool.end();
      }
    }, 240_000);

    it('stops after one call on a rejected credential and reports a configuration error', async () => {
      const goal = 'SENTINEL_UNAUTHORIZED';
      const { projectId, sessionId } = await startStudy('Generator 401');
      generatorPlans.set(goal, [{ status: 401 }, { output: validDiagram }]);
      const database = createDatabase(environment.databaseUrl);
      try {
        await askForDiagram(projectId, sessionId, goal);
        const artifact = await eventually(async () => (await artifactsOf(projectId)).find((entry) => entry.status === 'fallback'));
        const row = (await database.pool.query<{ reason: string }>('SELECT reason FROM static_artifacts WHERE id=$1', [artifact.artifactId])).rows[0]!;
        expect(row.reason).toMatch(/^configuration_error/);
        expect(generatorRequestsFor(goal)).toHaveLength(1);
        const attempts = (await database.pool.query('SELECT attempt_class, unavailability FROM provider_attempts WHERE artifact_id=$1', [artifact.artifactId])).rows;
        expect(attempts).toEqual([{ attempt_class: 'configuration_error', unavailability: 'reconnect_required' }]);
      } finally {
        generatorPlans.delete(goal);
        await database.pool.end();
      }
    }, 180_000);

    it('waits for Retry-After after a 429 and does not spend one of the three attempts', async () => {
      const goal = 'SENTINEL_RATE_LIMITED';
      const { projectId, sessionId } = await startStudy('Generator 429');
      generatorPlans.set(goal, [{ status: 429, headers: { 'retry-after': '2' } }, { output: validDiagram }]);
      const database = createDatabase(environment.databaseUrl);
      try {
        await askForDiagram(projectId, sessionId, goal);
        const artifact = await eventually(async () => (await artifactsOf(projectId)).find((entry) => entry.status === 'ready'));
        const requests = generatorRequestsFor(goal);
        expect(requests).toHaveLength(2);
        expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(1_900);
        const attempts = (await database.pool.query('SELECT attempt_class, unavailability, validation FROM provider_attempts WHERE artifact_id=$1 ORDER BY attempt_number', [artifact.artifactId])).rows;
        expect(attempts).toEqual([
          { attempt_class: 'rejected', unavailability: 'provider_busy', validation: null },
          { attempt_class: 'received', unavailability: null, validation: 'accepted' },
        ]);
        // The rejection is not an attempt: the artifact still has the whole budget after the first valid answer.
        expect((await database.pool.query('SELECT attempts FROM static_artifacts WHERE id=$1', [artifact.artifactId])).rows[0]).toEqual({ attempts: 1 });
      } finally {
        generatorPlans.delete(goal);
        await database.pool.end();
      }
    }, 180_000);

    it('removes the raw outputs of finished artifact work after 90 days and keeps the measures, the costs and the artifact', async () => {
      const goal = 'SENTINEL_RETENTION';
      const rawSentinel = 'RAW_OUTPUT_SENTINEL_REFUSED';
      const { projectId, sessionId } = await startStudy('Artifact retention');
      generatorPlans.set(goal, [{ output: invalidDiagram(rawSentinel) }, { output: validDiagram }]);
      const database = createDatabase(environment.databaseUrl);
      try {
        await askForDiagram(projectId, sessionId, goal);
        const artifact = await eventually(async () => (await artifactsOf(projectId)).find((entry) => entry.status === 'ready'));
        const before = (await database.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM provider_attempts WHERE artifact_id=$1 AND raw_output IS NOT NULL', [artifact.artifactId])).rows[0]!;
        expect(before.n).toBe(2);
        const expired = new Date(Date.now() + 91 * 24 * 60 * 60 * 1000);
        await applyTechnicalRetention(database.pool, new Date(Math.max(expired.getTime(), Date.parse('2026-04-15T00:00:00Z'))));
        const rows = (await database.pool.query<{ raw_output: unknown; duration_ms: number | null; cost_provenance: string | null; token_usage: unknown }>('SELECT raw_output, duration_ms, cost_provenance, token_usage FROM provider_attempts WHERE artifact_id=$1 ORDER BY attempt_number', [artifact.artifactId])).rows;
        expect(rows).toHaveLength(2);
        for (const row of rows) {
          expect(row.raw_output).toBeNull();
          expect(row.duration_ms).not.toBeNull();
          expect(row.cost_provenance).not.toBeNull();
          expect(row.token_usage).not.toBeNull();
        }
        expect(JSON.stringify(rows)).not.toContain(rawSentinel);
        const kept = (await artifactsOf(projectId)).find((entry) => entry.artifactId === artifact.artifactId);
        expect(kept).toMatchObject({ status: 'ready', semanticSummary: validDiagram.semanticSummary });
        expect(kept?.source).toContain('primario[Primario] --> replica[Replica]');
      } finally {
        generatorPlans.delete(goal);
        await database.pool.end();
      }
    }, 180_000);
  });
});
