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

async function waitForCreatedEvent(response: Response, controller: AbortController): Promise<string> {
  if (!response.body) throw new Error('The SSE response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for project event.')), Math.max(1, deadline - Date.now()))),
      ]);
      if (next.done) break;
      transcript += decoder.decode(next.value, { stream: true });
      if (transcript.includes('event: project_created')) return transcript;
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  throw new Error(`The project-created event was not received. Stream: ${transcript}`);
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
    const receipt = await client.createProject({ commandId, name: 'Walking skeleton' });
    expect(receipt.status).toBe('accepted');
    expect(receipt.commandId).toBe(commandId);
    expect(receipt.seq).toBe(1);

    const controller = new AbortController();
    const stream = await authenticatedFetch(
      `${baseUrl}/api/projects/${receipt.projectId}/events?after=${receipt.seq}`,
      { signal: controller.signal },
    );
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const transcript = await waitForCreatedEvent(stream, controller);
    expect(transcript).toContain('"type":"project_created"');

    const snapshot = await client.getProject(receipt.projectId);
    expect(snapshot).toMatchObject({ status: 'ready', asOfSeq: 2, name: 'Walking skeleton' });
    expect(await client.listProjects()).toHaveLength(1);

    await environment.restart();
    const restartedClient = clientAtCurrentAddress();
    const retried = await restartedClient.createProject({ commandId, name: 'Walking skeleton' });
    expect(retried).toEqual(receipt);
    expect(await restartedClient.listProjects()).toHaveLength(1);
    await expect(restartedClient.createProject({ commandId, name: 'Different payload' })).rejects.toMatchObject({
      status: 409,
      code: 'command_id_reused',
    } satisfies Partial<MentatApiError>);
  }, 90_000);

  it('does not issue another bootstrap token after the first account exists', async () => {
    await expect(environment.runCli(['bootstrap-token', '--json'])).rejects.toThrow(/Bootstrap is closed/);
  });
});
