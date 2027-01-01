import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment } from '../../packages/testing/src/index';
import { startProvider, type ProviderAnswer } from '../e2e/support/fixtb-study';

/** A guided turn is recoverable with its decision, but an ordinary study action is never an experiment. */
export const unassignedSuggestion = {
  technique: expect.any(String), experimentId: null, hintLevel: 0, version: expect.any(Number), at: expect.any(String),
};

/** A local provider and a real installation. Answer queues and cookies belong to this caller only. */
export async function studyEnvironment(reviewer?: (request: string) => ProviderAnswer, options: {
  pluginDirectory?: string; coverage?: 'covered' | 'recorded'; exercise?(tools: string[], request: string): ProviderAnswer | Promise<ProviderAnswer>;
} = {}) {
  const answers: ProviderAnswer[] = [];
  const requests: string[] = [];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    return answers.shift();
  }, { secondNode: true, reviewer, exercise: options.exercise });
  const environment = await createTestEnvironment({ startWeb: true, startWorker: true, pluginDirectory: options.pluginDirectory, coverage: options.coverage }).catch(async (error) => { await provider.close(); throw error; });
  const close = async () => { try { await environment.close(); } finally { await provider.close(); } };
  let cookie = '';
  const connect = () => new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (url, options) => {
    const headers = new Headers(options?.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(url, { ...options, headers });
    const updated = response.headers.get('set-cookie');
    if (updated) cookie = updated.split(';', 1)[0]!;
    return response;
  } });
  const client = connect();
  try {
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'studio@example.test', password: 'a-good-test-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${provider.url}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    for (const role of ['tutor', 'roadmap_generator', ...reviewer ? ['reviewer' as const] : []] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentials.find((c) => c.kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      if (disclosure.role === 'tutor' || (reviewer && disclosure.role === 'reviewer')) {
        await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      }
    }
  } catch (error) { await close(); throw error; }
  async function project(topic: string, { learner = client, scorePredictions }: { learner?: MentatClient; scorePredictions?: true } = {}) {
    const { projectId } = await learner.createProject({ commandId: newCommandId(), topic, ...(scorePredictions && { scorePredictions }), goal: { expectedKnowledge: topic, expectedCapabilities: 'Applicare' } });
    await expect.poll(async () => (await learner.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    provider.performanceId.current = randomUUID();
    await learner.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: provider.performanceId.current, statement: 'Risultato' }] });
    await learner.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await learner.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await learner.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await learner.getProject(projectId)).roadmap!.version });
    const activation = await learner.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'a' });
    const sessionId = activation.refs.sessionId!;
    async function begin(text: string, ...calls: ProviderAnswer[]) {
      const current = (await learner.getProject(projectId)).focus;
      answers.push(...calls);
      return learner.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: current.activeSessionId!, expectedActivationVersion: current.activationVersion, text });
    }
    async function send(text: string, ...calls: ProviderAnswer[]) {
      const sent = await begin(text, ...calls);
      const read = async () => (await learner.getProject(projectId)).conversation!.entries.find((entry) => entry.author === 'tutor' && entry.seq > sent.seq);
      await expect.poll(read, { timeout: 30_000 }).toBeDefined();
      return (await read())!;
    }
    return { projectId, sessionId, begin, send };
  }
  return { client, connect, environment, requests, project, close, enqueue: (...calls: ProviderAnswer[]) => answers.push(...calls) };
}
