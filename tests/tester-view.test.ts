import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;

async function request(
  baseUrl: string,
  path: string,
  cookie?: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function readSseEvent(response: Response, controller: AbortController, eventName: string): Promise<string> {
  if (!response.body) throw new Error('The SSE response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const marker = `event: ${eventName}`;
  let transcript = '';
  // A wall-clock watchdog bounds a real HTTP/SSE worker flow; fake timers cannot advance network delivery.
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    while (!transcript.includes(marker)) {
      const next = await reader.read();
      if (next.done) break;
      transcript += decoder.decode(next.value, { stream: true });
    }
    return transcript;
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

function expectNoTesterData(value: unknown): void {
  const serialized = JSON.stringify(value).toLowerCase();
  expect(serialized).not.toContain('elo');
  expect(serialized).not.toContain('diagnostic');
}

describe('tester view access', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
  }, 30_000);

  it('keeps the view disabled until the owner is enabled, and never lets an administrator read a learner view', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');

    const code = await createBootstrapCode(environment);
    const bootstrap = await request(baseUrl, '/api/auth/bootstrap', undefined, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code,
        email: 'admin@example.test',
        password: 'a-long-admin-password',
        birthYear: 1990,
      }),
    });
    expect(bootstrap.status, environment.logs).toBe(201);
    const admin = await bootstrap.json() as { accountId: string };
    const adminCookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';

    const created = await request(baseUrl, '/api/admin/accounts', adminCookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'learner@example.test', password: 'a-long-learner-password', birthYear: 1990 }),
    });
    expect(created.status, environment.logs).toBe(201);
    const learner = await created.json() as { accountId: string; testerViewEnabled: boolean; isTest: boolean };
    expect(learner).toMatchObject({ testerViewEnabled: false, isTest: false });
    const accounts = await request(baseUrl, '/api/admin/accounts', adminCookie);
    expect((await accounts.json() as Array<{ accountId: string; testerViewEnabled: boolean; isTest: boolean }>).find(
      (account) => account.accountId === learner.accountId,
    )).toMatchObject({ testerViewEnabled: false, isTest: false });

    const login = await request(baseUrl, '/api/auth/login', undefined, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'learner@example.test', password: 'a-long-learner-password' }),
    });
    expect(login.status).toBe(200);
    const learnerCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';

    const anonymousView = await request(baseUrl, '/api/account/tester-view');
    expect(anonymousView.status).toBe(401);
    const disabledView = await request(baseUrl, '/api/account/tester-view', learnerCookie);
    expect(disabledView.status).toBe(403);
    const disabledToggle = await request(baseUrl, '/api/account/tester-view', learnerCookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: true }),
    });
    expect(disabledToggle.status).toBe(403);

    const enabled = await request(baseUrl, `/api/admin/accounts/${learner.accountId}`, adminCookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ testerViewEnabled: true }),
    });
    expect(enabled.status, environment.logs).toBe(200);
    expect(await enabled.json()).toMatchObject({
      accountId: learner.accountId,
      testerViewEnabled: true,
      isTest: false,
    });

    const attemptedTestConversion = await request(baseUrl, `/api/admin/accounts/${learner.accountId}`, adminCookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ testerViewEnabled: true, isTest: true }),
    });
    expect(attemptedTestConversion.status).toBe(400);
    const ownerSession = await request(baseUrl, '/api/auth/session', learnerCookie);
    expect(await ownerSession.json()).toMatchObject({ isTestAccount: false });

    const initialState = await request(baseUrl, '/api/account/tester-view', learnerCookie);
    expect(initialState.status).toBe(200);
    expect(await initialState.json()).toEqual({ enabled: true, active: false });

    const activated = await request(baseUrl, '/api/account/tester-view', learnerCookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: true }),
    });
    expect(activated.status).toBe(200);
    expect(await activated.json()).toMatchObject({
      enabled: true,
      active: true,
      panel: {
        phase: 'projects',
        screen: '/',
        accountId: learner.accountId,
        projects: [],
      },
    });
    const ownerMismatch = await request(baseUrl, `/api/account/tester-view?accountId=${admin.accountId}`, learnerCookie);
    expect(ownerMismatch.status).toBe(404);

    const adminAttemptWhileActive = await request(
      baseUrl,
      `/api/account/tester-view?accountId=${learner.accountId}`,
      adminCookie,
    );
    expect(adminAttemptWhileActive.status).toBe(403);

    const createProject = await request(baseUrl, '/api/projects', learnerCookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'Tester API project',
        goal: {
          expectedKnowledge: 'How project creation is authorized.',
          expectedCapabilities: 'Create a project through the public API.',
        },
      }),
    });
    expect(createProject.status).toBe(202);
    const receipt = await createProject.json() as { projectId: string };
    expectNoTesterData(receipt);

    const streamController = new AbortController();
    const stream = await request(
      baseUrl,
      `/api/projects/${receipt.projectId}/events?after=0`,
      learnerCookie,
      { signal: streamController.signal },
    );
    const streamContents = await readSseEvent(stream, streamController, 'project_created');
    expectNoTesterData(streamContents);

    const snapshotResponse = await request(baseUrl, `/api/projects/${receipt.projectId}`, learnerCookie);
    expect(snapshotResponse.status).toBe(200);
    const snapshot = await snapshotResponse.json();
    expectNoTesterData(snapshot);

    const activePanel = await request(baseUrl, '/api/account/tester-view', learnerCookie);
    expect(activePanel.status).toBe(200);
    expect(await activePanel.json()).toMatchObject({
      active: true,
      panel: {
        accountId: learner.accountId,
        projects: [{ projectId: receipt.projectId, status: 'ready', asOfSeq: 2 }],
      },
    });


    const deactivated = await request(baseUrl, '/api/account/tester-view', learnerCookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: false }),
    });
    expect(deactivated.status).toBe(200);
    expect(await deactivated.json()).toEqual({ enabled: true, active: false });
    const disabledByAdmin = await request(baseUrl, `/api/admin/accounts/${learner.accountId}`, adminCookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ testerViewEnabled: false }),
    });
    expect(disabledByAdmin.status).toBe(200);
    expect(await disabledByAdmin.json()).toMatchObject({ testerViewEnabled: false });
    const revokedViewRead = await request(baseUrl, '/api/account/tester-view', learnerCookie);
    const revokedViewToggle = await request(baseUrl, '/api/account/tester-view', learnerCookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: true }),
    });
    expect([revokedViewRead.status, revokedViewToggle.status]).toEqual([403, 403]);
  }, 90_000);

});
