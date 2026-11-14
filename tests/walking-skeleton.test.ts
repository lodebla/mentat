import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId, type MentatApiError } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let cookie = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function clientAtCurrentAddress(): MentatClient {
  if (!environment.baseUrl) throw new Error('The test web server is not running.');
  return new MentatClient({ baseUrl: environment.baseUrl, fetch: authenticatedFetch });
}

async function waitForSseEvent(response: Response, controller: AbortController, eventName: string): Promise<string> {
  if (!response.body) throw new Error('The SSE response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  const marker = `event: ${eventName}`;
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${eventName}.`)), Math.max(1, deadline - Date.now()))),
      ]);
      if (next.done) break;
      transcript += decoder.decode(next.value, { stream: true });
      if (transcript.includes(marker)) return transcript;
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  throw new Error(`The ${eventName} event was not received. Stream: ${transcript}`);
}

describe('walking skeleton public API and CLI', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  }, 90_000);

  afterAll(async () => {
    if (!environment) return;
    const buildDirectory = resolve(process.cwd(), 'apps/web', `.next-test-${environment.databaseName}`);
    await environment.close();
    expect(existsSync(buildDirectory)).toBe(false);
  }, 30_000);

  it('protects access, accepts a command, completes it through the worker, streams the fact, and remains idempotent after restart', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const anonymous = await fetch(`${baseUrl}/api/projects`);
    expect(anonymous.status, environment.logs).toBe(401);

    const code = await createBootstrapCode(environment);
    const client = clientAtCurrentAddress();
    const bootstrapResult = await client.bootstrap({ code, email: 'first@example.test', password: 'a-long-test-password', birthYear: 1990 });
    if ('message' in bootstrapResult) throw new Error(bootstrapResult.message);
    const account = bootstrapResult;
    expect(account.email).toBe('first@example.test');
    expect(cookie).toContain('mentat_session=');
    await expect(client.getSession()).resolves.toEqual(account);
    const initialPreferences = await client.getTelemetryPreferences();
    expect(initialPreferences).toMatchObject({
      birthYearRequired: false,
      destination: null,
      requiresChoice: true,
      authorized: { diagnostics: false, quality: false, content: false },
    });
    const savedPreferences = await client.saveTelemetryPreferences({
      account: { quality: true, content: false },
      instance: { diagnostics: true, quality: true, content: false },
    });
    expect(savedPreferences).toMatchObject({
      requiresChoice: false,
      destination: null,
      authorized: { diagnostics: false, quality: false, content: false },
    });

    const commandId = newCommandId();
    const topic = 'Distributed systems';
    const goal = {
      expectedKnowledge: 'How replicated logs remain consistent.',
      expectedCapabilities: 'Diagnose a split-brain failure.',
    };

    expect(commandId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    const command = { commandId, topic, goal };
    const receipt = await client.createProject(command);
    expect(receipt.status).toBe('accepted');
    expect(receipt.commandId).toBe(commandId);
    expect(receipt.seq).toBe(1);
    expect(receipt.refs).toEqual({ projectId: receipt.projectId });

    const controller = new AbortController();
    const stream = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=${receipt.seq}`,
      { signal: controller.signal },
    );
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const transcript = await waitForSseEvent(stream, controller, 'project_created');
    expect(transcript).toContain('retry: 3000');
    expect(transcript).toContain('"type":"project_created"');
    expect(transcript).toContain('"topic":"Distributed systems"');
    expect(transcript).toContain('"expectedKnowledge":"How replicated logs remain consistent."');
    expect(transcript).toContain('"expectedCapabilities":"Diagnose a split-brain failure."');
    const replayController = new AbortController();
    const replay = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=0`,
      { signal: replayController.signal },
    );
    const replayTranscript = await waitForSseEvent(replay, replayController, 'project_created');
    expect(replayTranscript).toContain('event: project_creation_accepted');
    expect(replayTranscript).toContain('event: project_created');
    expect(replayTranscript).toContain('"expectedKnowledge":"How replicated logs remain consistent."');

    const headerController = new AbortController();
    const headerReplay = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=0`,
      { headers: { 'last-event-id': '1' }, signal: headerController.signal },
    );
    const headerTranscript = await waitForSseEvent(headerReplay, headerController, 'project_created');
    expect(headerTranscript).not.toContain('event: project_creation_accepted');

    const resyncController = new AbortController();
    const unknownCursor = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=999`,
      { signal: resyncController.signal },
    );
    const resyncTranscript = await waitForSseEvent(unknownCursor, resyncController, 'resync');
    expect(resyncTranscript).toContain('\"reason\":\"cursor_unknown\"');
    expect(resyncTranscript).not.toContain('id:');

    const outdatedController = new AbortController();
    const outdated = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=0&protocol=2`,
      { signal: outdatedController.signal },
    );
    const outdatedTranscript = await waitForSseEvent(outdated, outdatedController, 'client_outdated');
    expect(outdatedTranscript).toContain('"requiredProtocol":1');

    const snapshot = await client.getProject(receipt.projectId);
    expect(snapshot).toMatchObject({ status: 'ready', asOfSeq: 2, topic, goal });
    expect(snapshot).not.toHaveProperty('roadmap');
    expect(snapshot).not.toHaveProperty('evidence');
    expect(snapshot).not.toHaveProperty('milestones');
    expect(snapshot).not.toHaveProperty('concessions');
    expect(await client.listProjects()).toMatchObject([{ topic }]);
    const recentPage = await client.getProjectEventHistory(receipt.projectId, undefined, 1);
    expect(recentPage.events.map((event) => event.seq)).toEqual([2]);
    expect(recentPage.events[0]).toMatchObject({
      type: 'project_created',
      refs: { projectId: receipt.projectId },
      data: { topic, goal },
    });
    expect(recentPage.events[0]?.recordedAt).toBeTruthy();
    expect(recentPage.nextBefore).toBe(2);
    const olderCursor = recentPage.nextBefore;
    if (olderCursor === null) throw new Error('The event history did not offer a previous page.');
    const olderPage = await client.getProjectEventHistory(receipt.projectId, olderCursor, 1);
    expect(olderPage.events.map((event) => event.seq)).toEqual([1]);
    expect(olderPage.events[0]?.data).toMatchObject({ status: 'ready', asOfSeq: 2, topic, goal });
    expect(olderPage.nextBefore).toBeNull();
    expect([...recentPage.events, ...olderPage.events].map((event) => event.type).sort()).toEqual([
      'project_created',
      'project_creation_accepted',
    ].sort());

    // Losing the delivery index forces resynchronization but does not erase domain history.
    const database = createDatabase(environment.databaseUrl);
    try {
      await database.pool.query('DELETE FROM project_event_deliveries WHERE project_id = $1', [receipt.projectId]);
    } finally {
      await database.pool.end();
    }
    const expiredController = new AbortController();
    const expiredStream = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=1`,
      { signal: expiredController.signal },
    );
    const expiredTranscript = await waitForSseEvent(expiredStream, expiredController, 'resync');
    expect(expiredTranscript).toContain('"reason":"cursor_expired"');
    await expect(client.getProject(receipt.projectId)).resolves.toMatchObject({ status: 'ready', topic, goal });
    expect((await client.getProjectEventHistory(receipt.projectId, undefined, 100)).events.map((event) => event.seq)).toEqual([1, 2]);

    await environment.restart();
    const restartedClient = clientAtCurrentAddress();
    const retried = await restartedClient.createProject(command);
    expect(retried).toEqual(receipt);
    expect(await restartedClient.listProjects()).toHaveLength(1);
    await expect(restartedClient.getProject(receipt.projectId)).resolves.toMatchObject({ topic, goal });
    await expect(restartedClient.createProject({
      ...command,
      goal: { ...goal, expectedKnowledge: 'Different payload' },
    })).rejects.toMatchObject({
      status: 409,
      code: 'command_id_reused',
      details: { error: 'command_id_reused', message: 'This commandId was already used with a different payload.' },
    } satisfies Partial<MentatApiError>);
  }, 90_000);

  it('replays a fact committed between the snapshot and stream connection', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const client = clientAtCurrentAddress();
    await environment.killWorkers();
    let projectId: string;
    let snapshotSeq: number;
    try {
      const receipt = await client.createProject({
        commandId: newCommandId(),
        topic: 'Snapshot to stream',
        goal: { expectedKnowledge: 'Event replay', expectedCapabilities: 'Recover missed events' },
      });
      projectId = receipt.projectId;
      const snapshot = await client.getProject(projectId);
      snapshotSeq = snapshot.asOfSeq;
      expect(snapshotSeq).toBe(1);
    } finally {
      await environment.startWorker();
    }
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    const controller = new AbortController();
    const stream = await authenticatedFetch(
      `${baseUrl}/api/projects/${projectId}/events?after=${snapshotSeq}`,
      { signal: controller.signal },
    );
    const transcript = await waitForSseEvent(stream, controller, 'project_created');
    expect(transcript).toContain('"topic":"Snapshot to stream"');
  }, 90_000);

  it('does not issue another bootstrap token after the first account exists', async () => {
    await expect(environment.runCli(['bootstrap-token', '--json'])).rejects.toThrow(/Bootstrap is closed/);
  });
});

it('cleans up its web server and build directory on SIGTERM', async () => {
  const script = `
    import { createTestEnvironment } from './packages/testing/src/index.ts';
    const environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    const pids = process._getActiveHandles().filter((handle) => handle.constructor.name === 'ChildProcess').map((handle) => handle.pid);
    console.log('ENVIRONMENT_READY ' + JSON.stringify({ baseUrl: environment.baseUrl, databaseName: environment.databaseName, pids }));
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let children: number[] = [];
  let cleaned = false;
  try {
    const { promise: readyPromise, resolve: resolveReady, reject } = Promise.withResolvers<{
      baseUrl: string; databaseName: string; pids: number[];
    }>();
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = stdout.match(/ENVIRONMENT_READY (.+)\n/);
      if (match?.[1]) resolveReady(JSON.parse(match[1]) as { baseUrl: string; databaseName: string; pids: number[] });
    });
    child.once('exit', () => reject(new Error(`Environment exited early: ${stderr}`)));
    const ready = await readyPromise;
    children = ready.pids;
    expect(children).toHaveLength(2);
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const [code, signal] = await exited;
    expect({ code, signal }).toEqual({ code: 143, signal: null });
    await expect(fetch(ready.baseUrl, { signal: AbortSignal.timeout(5_000) })).rejects.toThrow();
    for (const pid of children) expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(resolve(process.cwd(), 'apps/web', `.next-test-${ready.databaseName}`))).toBe(false);
    cleaned = true;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (!cleaned) {
      for (const pid of children) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ }
      }
    }
  }
}, 120_000);
