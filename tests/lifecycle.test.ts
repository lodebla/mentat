import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const archiveInstant = new Date('2026-11-12T12:34:56.000Z');
const archiveClock = { now: () => new Date(archiveInstant) };
let environment: TestEnvironment;
let cookie = '';
let client: MentatClient;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function baseUrl(): string {
  if (!environment.baseUrl) throw new Error('The test web server is not running.');
  return environment.baseUrl;
}

async function waitForEvent(projectId: string, after: number, type: string): Promise<void> {
  const controller = new AbortController();
  const response = await authenticatedFetch(
    `${baseUrl()}/api/projects/${projectId}/events?after=${after}`,
    { signal: controller.signal },
  );
  if (!response.ok || !response.body) {
    throw new Error(`Could not subscribe to project events: ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${type}`)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`The ${type} project event stream ended early.`);
      transcript += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
    controller.abort();
  }
}


describe('project archival lifecycle API', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ clock: archiveClock, startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: baseUrl(), fetch: authenticatedFetch });
    const bootstrap = await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 'archive@example.test',
      password: 'a-long-archive-test-password',
      birthYear: 1990,
    });
    if ('message' in bootstrap) throw new Error(bootstrap.message);
    await client.saveTelemetryPreferences({
      account: { quality: true, content: false },
      instance: { diagnostics: true, quality: true, content: false },
    });
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
  }, 30_000);

  it('archives idempotently, declares retained effects, and hides the unchanged project from ordinary reads', async () => {
    const created = await client.createProject({
      commandId: newCommandId(),
      topic: 'Archival lifecycle',
      goal: { expectedKnowledge: 'How archives preserve history.', expectedCapabilities: 'Explain ordinary-use exclusion.' },
    });
    await waitForEvent(created.projectId, created.seq, 'project_created');
    const active = await client.getProject(created.projectId);

    const commandId = newCommandId();
    const first = await client.archiveProject(created.projectId, { commandId });
    expect(first).toMatchObject({
      receipt: { status: 'completed', commandId, projectId: created.projectId },
      lifecycle: {
        projectId: created.projectId,
        objectType: 'project',
        objectId: created.projectId,
        transition: 'archived',
        occurredAt: archiveInstant.toISOString(),
      },
      retained: true,
      excludedFromOrdinaryUse: true,
    });

    const replay = await client.archiveProject(created.projectId, { commandId });
    expect(replay).toEqual(first);

    const repeated = await client.archiveProject(created.projectId, { commandId: newCommandId() });
    expect(repeated.lifecycle).toEqual(first.lifecycle);
    expect(repeated.receipt.seq).toBe(first.receipt.seq);

    expect(await client.listProjects()).toEqual([]);
    const ordinaryRead = await authenticatedFetch(`${baseUrl()}/api/projects/${created.projectId}`);
    expect(ordinaryRead.status, environment.logs).toBe(404);
    const ordinaryHistory = await authenticatedFetch(
      `${baseUrl()}/api/projects/${created.projectId}/events/history`,
    );
    expect(ordinaryHistory.status, environment.logs).toBe(404);
    const ordinaryEventStream = await authenticatedFetch(
      `${baseUrl()}/api/projects/${created.projectId}/events?after=${first.receipt.seq}`,
    );
    expect(ordinaryEventStream.status, environment.logs).toBe(404);

    expect(await client.listProjects({ includeArchived: true })).toEqual([{
      projectId: created.projectId,
      topic: active.topic,
      status: 'ready',
      asOfSeq: first.receipt.seq,
      archivedAt: archiveInstant.toISOString(),
    }]);
    expect(await client.getProject(created.projectId, { includeArchived: true })).toEqual({
      ...active,
      asOfSeq: first.receipt.seq,
      archivedAt: archiveInstant.toISOString(),
    });

    const history = await client.getProjectEventHistory(created.projectId, undefined, 50, { includeArchived: true });
    expect(history.events.filter((event) => event.type === 'project_archived')).toHaveLength(1);

  }, 90_000);
});
