import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
    await environment?.close();
  }, 30_000);

  it('protects access, accepts a command, completes it through the worker, streams the fact, and remains idempotent after restart', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const anonymous = await fetch(`${baseUrl}/api/projects`);
    expect(anonymous.status, environment.logs).toBe(401);

    const code = await createBootstrapCode(environment);
    const client = clientAtCurrentAddress();
    const bootstrapResult = await client.bootstrap({ code, email: 'first@example.test', password: 'a-long-test-password' });
    if ('message' in bootstrapResult) throw new Error(bootstrapResult.message);
    const account = bootstrapResult;
    expect(account.email).toBe('first@example.test');
    expect(cookie).toContain('mentat_session=');
    await expect(client.getSession()).resolves.toEqual(account);

    const commandId = newCommandId();

    expect(commandId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    const receipt = await client.createProject({ commandId, name: 'Walking skeleton' });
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

    const replayController = new AbortController();
    const replay = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=0`,
      { signal: replayController.signal },
    );
    const replayTranscript = await waitForSseEvent(replay, replayController, 'project_created');
    expect(replayTranscript).toContain('event: project_creation_accepted');
    expect(replayTranscript).toContain('event: project_created');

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
    expect(snapshot).toMatchObject({ status: 'ready', asOfSeq: 2, name: 'Walking skeleton' });
    expect(await client.listProjects()).toHaveLength(1);
    const recentPage = await client.getProjectEventHistory(receipt.projectId, undefined, 1);
    expect(recentPage.events.map((event) => event.seq)).toEqual([2]);
    expect(recentPage.events[0]).toMatchObject({
      type: 'project_created',
      refs: { projectId: receipt.projectId },
    });
    expect(recentPage.events[0]?.recordedAt).toBeTruthy();
    expect(recentPage.nextBefore).toBe(2);
    const olderCursor = recentPage.nextBefore;
    if (olderCursor === null) throw new Error('The event history did not offer a previous page.');
    const olderPage = await client.getProjectEventHistory(receipt.projectId, olderCursor, 1);
    expect(olderPage.events.map((event) => event.seq)).toEqual([1]);
    expect(olderPage.events[0]?.data).toMatchObject({ status: 'ready', asOfSeq: 2 });
    expect(olderPage.nextBefore).toBeNull();

    await environment.restart();
    const restartedClient = clientAtCurrentAddress();
    const retried = await restartedClient.createProject({ commandId, name: 'Walking skeleton' });
    expect(retried).toEqual(receipt);
    expect(await restartedClient.listProjects()).toHaveLength(1);
    await expect(restartedClient.createProject({ commandId, name: 'Different payload' })).rejects.toMatchObject({
      status: 409,
      code: 'command_id_reused',
      details: { error: 'command_id_reused', message: 'This commandId was already used with a different payload.' },
    } satisfies Partial<MentatApiError>);
  }, 90_000);

  it('does not issue another bootstrap token after the first account exists', async () => {
    await expect(environment.runCli(['bootstrap-token', '--json'])).rejects.toThrow(/Bootstrap is closed/);
  });
});
