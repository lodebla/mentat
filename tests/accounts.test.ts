import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let telemetryCapture: { destination: string; requestCount(): number; close(): Promise<void> } | undefined;
let adminCookie = '';
let adminEmail = '';
let adminPassword = '';
const apiTestInstant = new Date('2026-12-31T23:59:59.000Z');
const apiTestClock = { now: () => new Date(apiTestInstant) };
interface SmtpCapture {
  readonly url: string;
  readonly messages: string[];
  close(): Promise<void>;
}

function decodeQuotedPrintable(input: string): string {
  return input
    .replace(/=\r\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_sequence, hexadecimal: string) =>
      String.fromCharCode(Number.parseInt(hexadecimal, 16)));
}

async function createSmtpCapture(): Promise<SmtpCapture> {
  const messages: string[] = [];
  const server = createServer((socket) => {
    let buffer = '';
    let message = '';
    let receivingMessage = false;
    socket.write('220 mentat-test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (receivingMessage) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          message += buffer.slice(0, end);
          messages.push(decodeQuotedPrintable(message.replace(/\r\n\.\./g, '\r\n.')));
          buffer = buffer.slice(end + 5);
          message = '';
          receivingMessage = false;
          socket.write('250 message accepted\r\n');
          continue;
        }

        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd < 0) return;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        if (line.toUpperCase().startsWith('DATA')) {
          receivingMessage = true;
          socket.write('354 end with <CR><LF>.<CR><LF>\r\n');
        } else if (line.toUpperCase().startsWith('QUIT')) {
          socket.write('221 closing connection\r\n');
          socket.end();
          return;
        } else {
          socket.write('250 mentat-test\r\n');
        }
      }
    });
  });

  let resolveListening!: () => void;
  let rejectListening!: (error: Error) => void;
  const listening = new Promise<void>((resolve, reject) => {
    resolveListening = resolve;
    rejectListening = reject;
  });
  server.once('error', rejectListening);
  server.listen(0, '127.0.0.1', resolveListening);
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The SMTP capture server did not get a TCP port.');
  return {
    url: `smtp://127.0.0.1:${address.port}`,
    messages,
    close: () => {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}
async function createTelemetryCapture(): Promise<{ destination: string; requestCount(): number; close(): Promise<void> }> {
  let requestCount = 0;
  const server = createHttpServer((_request, response) => {
    requestCount += 1;
    response.writeHead(204).end();
  });
  const listening = new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The telemetry capture server did not get a TCP port.');
  return {
    destination: `http://127.0.0.1:${address.port}/otlp`,
    requestCount: () => requestCount,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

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
  const timeout = setTimeout(() => controller.abort(), 60_000);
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

/** The administrator of the shared instance (the first test creates it); bootstraps one when a test runs alone. */
async function ensureAdministrator(baseUrl: string, email: string): Promise<string> {
  if (adminCookie) return adminCookie;
  const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: await createBootstrapCode(environment),
      email,
      password: 'a-long-admin-password',
      birthYear: 1990,
    }),
  });
  expect(bootstrap.status, environment.logs).toBe(201);
  adminCookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  return adminCookie;
}

describe('account bootstrap and ownership', () => {
  beforeAll(async () => {
    const capture = await createTelemetryCapture();
    telemetryCapture = capture;
    try {
      environment = await createTestEnvironment({
        clock: apiTestClock,
        telemetryDestination: capture.destination,
        startWeb: true,
        startWorker: true,
      });
    } catch (error) {
      await capture.close();
      throw error;
    }
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
    await telemetryCapture?.close();
  }, 30_000);

  it('serializes concurrent first-account creation even when each request has a different valid code', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');

    const [firstCode, secondCode] = await Promise.all([
      createBootstrapCode(environment),
      createBootstrapCode(environment),
    ]);
    const responses = await Promise.all([
      fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: firstCode, email: 'first@example.test', password: 'a-first-test-password', birthYear: 1990 }),
      }),
      fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: secondCode, email: 'second@example.test', password: 'a-second-test-password', birthYear: 1990 }),
      }),
    ]);

    expect(responses.map((response) => response.status).sort(), environment.logs).toEqual([201, 409]);
    const created = responses.find((response) => response.status === 201);
    if (!created) throw new Error('No first account was created.');
    const cookie = created.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    adminCookie = cookie;
    const createdSession = await created.json() as { email: string };
    adminEmail = createdSession.email;
    adminPassword = adminEmail === 'first@example.test' ? 'a-first-test-password' : 'a-second-test-password';
    expect(cookie).toContain('mentat_session=');

    const accountList = await fetch(`${baseUrl}/api/admin/accounts`, { headers: { cookie } });
    expect(accountList.status).toBe(200);
    expect(await accountList.json()).toHaveLength(1);
  });
  it('creates test accounts through the administrator API and keeps their learner access without telemetry eligibility', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');

    const created = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        email: 'qa-account@example.test',
        password: 'a-qa-account-test-password',
        birthYear: 1995,
        isTest: true,
      }),
    });
    expect(created.status, environment.logs).toBe(201);
    const createdAccount = await created.json() as { accountId: string; email: string; isTest: boolean };
    expect(createdAccount).toMatchObject({ email: 'qa-account@example.test', isTest: true });

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'qa-account@example.test', password: 'a-qa-account-test-password' }),
    });
    expect(login.status, environment.logs).toBe(200);
    const learnerCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect(await login.json()).toMatchObject({ isTestAccount: true });

    const project = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'QA project',
        goal: { expectedKnowledge: 'Use a test account normally.', expectedCapabilities: 'Create an owned project.' },
      }),
    });
    expect(project.status, environment.logs).toBe(202);
    const acceptedProject = await project.json() as { projectId: string };
    const projectSnapshot = await fetch(`${baseUrl}/api/projects/${acceptedProject.projectId}`, {
      headers: { cookie: learnerCookie },
    });
    expect(projectSnapshot.status, environment.logs).toBe(200);
    expect(await projectSnapshot.json()).toMatchObject({
      projectId: acceptedProject.projectId,
      topic: 'QA project',
      goal: { expectedKnowledge: 'Use a test account normally.', expectedCapabilities: 'Create an owned project.' },
    });
    const administratorProjectAccess = await fetch(`${baseUrl}/api/projects/${acceptedProject.projectId}`, {
      headers: { cookie: adminCookie },
    });
    expect(administratorProjectAccess.status).toBe(404);

    const preferences = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      headers: { cookie: learnerCookie },
    });
    expect(preferences.status, environment.logs).toBe(200);
    const preferenceState = await preferences.json() as Record<string, unknown>;
    expect(preferenceState).toMatchObject({
      isTestAccount: true,
      requiresChoice: true,
      destination: telemetryCapture?.destination,
      purposes: {
        diagnostics: expect.any(String),
        quality: expect.any(String),
        content: expect.any(String),
      },
      authorized: { diagnostics: false, quality: false, content: false },
    });

    const attemptedOptIn = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({ account: { quality: true, content: true } }),
    });
    expect(attemptedOptIn.status, environment.logs).toBe(403);
    const learnerAdministration = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({
        email: 'forbidden-account@example.test',
        password: 'a-forbidden-account-password',
        birthYear: 1995,
        isTest: false,
      }),
    });
    expect(learnerAdministration.status).toBe(403);

    const markerMutation = await fetch(`${baseUrl}/api/admin/accounts/${createdAccount.accountId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ active: true, isTest: false }),
    });
    expect(markerMutation.status).toBe(400);
  });
  it('records scoped telemetry choices, applies effective policy, and revokes quality/content immediately', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');

    const administrator = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: adminCookie } });
    const administratorSession = await administrator.json() as { accountId: string };
    const initialResponse = await fetch(`${baseUrl}/api/telemetry/preferences`, { headers: { cookie: adminCookie } });
    expect(initialResponse.status, environment.logs).toBe(200);
    expect(await initialResponse.json()).toMatchObject({
      deploymentMode: 'self-hosted',
      destination: telemetryCapture?.destination,
      requiresChoice: true,
      choices: {
        account: { diagnostics: null, quality: true, content: false },
        instance: { diagnostics: true, quality: true, content: false },
      },
      authorized: { diagnostics: false, quality: false, content: false },
    });

    const savedInstance = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        account: { quality: true, content: false },
        instance: { diagnostics: true, quality: true, content: true },
      }),
    });
    expect(savedInstance.status, environment.logs).toBe(200);
    const administratorPreferences = await savedInstance.json() as Record<string, unknown>;
    expect(administratorPreferences).toMatchObject({
      requiresChoice: false,
      authorized: { diagnostics: true, quality: true, content: false },
    });
    const database = createDatabase(environment.databaseUrl);
    try {
      await database.pool.query(
        `INSERT INTO telemetry_decisions
           (id, scope, account_id, author_account_id, level, enabled, destination, information_version, decided_at)
         VALUES ($1, 'account', $2, $2, 'content', false, $3, 'telemetry-v0', $4)`,
        [randomUUID(), administratorSession.accountId, telemetryCapture?.destination ?? null, environment.clock.now()],
      );
    } finally {
      await database.pool.end();
    }
    const staleConsent = await fetch(`${baseUrl}/api/telemetry/preferences`, { headers: { cookie: adminCookie } });
    expect(staleConsent.status, environment.logs).toBe(200);
    expect(await staleConsent.json()).toMatchObject({
      informationVersion: 'telemetry-v1',
      requiresChoice: true,
      authorized: { diagnostics: false, quality: false, content: false },
    });
    const refreshedConsent = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        account: { quality: true, content: false },
        instance: { diagnostics: true, quality: true, content: true },
      }),
    });
    expect(refreshedConsent.status, environment.logs).toBe(200);
    expect(await refreshedConsent.json()).toMatchObject({
      informationVersion: 'telemetry-v1',
      requiresChoice: false,
      authorized: { diagnostics: true, quality: true, content: false },
    });

    const learnerCreation = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        email: 'telemetry-learner@example.test',
        password: 'a-telemetry-learner-password',
        birthYear: 1995,
      }),
    });
    expect(learnerCreation.status, environment.logs).toBe(201);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'telemetry-learner@example.test', password: 'a-telemetry-learner-password' }),
    });
    expect(login.status, environment.logs).toBe(200);
    const learnerCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const learner = await login.json() as { accountId: string; isTestAccount: boolean; isMinor: boolean };
    expect(learner).toMatchObject({ isTestAccount: false, isMinor: false });
    const initialLearnerPreferences = await fetch(`${baseUrl}/api/telemetry/preferences`, { headers: { cookie: learnerCookie } });
    expect(await initialLearnerPreferences.json()).toMatchObject({
      requiresChoice: true,
      authorized: { diagnostics: false, quality: false, content: false },
    });

    const optedIn = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({ account: { quality: true, content: true } }),
    });
    expect(optedIn.status, environment.logs).toBe(200);
    expect(await optedIn.json()).toMatchObject({
      requiresChoice: false,
      authorized: { diagnostics: true, quality: true, content: true },
    });

    const instanceOptOut = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        account: { quality: true, content: false },
        instance: { diagnostics: true, quality: false, content: false },
      }),
    });
    expect(instanceOptOut.status, environment.logs).toBe(200);
    const combinedPreferences = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      headers: { cookie: learnerCookie },
    });
    expect(await combinedPreferences.json()).toMatchObject({
      authorized: { diagnostics: true, quality: false, content: false },
    });
    const instanceOptIn = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        account: { quality: true, content: false },
        instance: { diagnostics: true, quality: true, content: true },
      }),
    });
    expect(instanceOptIn.status, environment.logs).toBe(200);
    const restoredPreferences = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      headers: { cookie: learnerCookie },
    });
    expect(await restoredPreferences.json()).toMatchObject({
      authorized: { diagnostics: true, quality: true, content: true },
    });
    const revoked = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({ account: { quality: false, content: false } }),
    });
    expect(revoked.status, environment.logs).toBe(200);
    const revokedPreferences = await revoked.json() as {
      authorized: { diagnostics: boolean; quality: boolean; content: boolean };
      decisions: Array<Record<string, unknown>>;
    };
    expect(revokedPreferences.authorized).toEqual({ diagnostics: true, quality: false, content: false });
    expect(revokedPreferences.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        scope: 'account',
        accountId: learner.accountId,
        authorAccountId: learner.accountId,
        level: 'quality',
        enabled: false,
        destination: telemetryCapture?.destination,
        informationVersion: 'telemetry-v1',
        decidedAt: environment.clock.now().toISOString(),
      }),
      expect.objectContaining({
        scope: 'instance',
        accountId: null,
        authorAccountId: administratorSession.accountId,
        level: 'diagnostics',
        enabled: true,
        destination: telemetryCapture?.destination,
        informationVersion: 'telemetry-v1',
      }),
    ]));
    const birthYearChange = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({ birthYear: 1994, account: { quality: false, content: false } }),
    });
    expect(birthYearChange.status).toBe(409);
    const minorCreation = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        email: 'minor@example.test',
        password: 'a-minor-test-password',
        birthYear: 2008,
      }),
    });
    expect(minorCreation.status, environment.logs).toBe(201);
    const minorLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'minor@example.test', password: 'a-minor-test-password' }),
    });
    expect(minorLogin.status, environment.logs).toBe(200);
    const minorCookie = minorLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect(await minorLogin.json()).toMatchObject({ isMinor: true });
    const minorOptIn = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: minorCookie },
      body: JSON.stringify({ account: { quality: true, content: false } }),
    });
    expect(minorOptIn.status, environment.logs).toBe(403);
    const minorOptOut = await fetch(`${baseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: minorCookie },
      body: JSON.stringify({ account: { quality: false, content: false } }),
    });
    expect(minorOptOut.status, environment.logs).toBe(200);
    expect(await minorOptOut.json()).toMatchObject({
      requiresChoice: false,
      authorized: { diagnostics: true, quality: false, content: false },
    });
    expect(telemetryCapture?.requestCount()).toBe(0);
    apiTestInstant.setTime(Date.parse('2027-01-01T00:00:00.000Z'));
    await environment.restart();
    const nextYearBaseUrl = environment.baseUrl;
    if (!nextYearBaseUrl) throw new Error('The test web server did not restart.');
    const newlyAdultLogin = await fetch(`${nextYearBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'minor@example.test', password: 'a-minor-test-password' }),
    });
    expect(newlyAdultLogin.status, environment.logs).toBe(200);
    expect(await newlyAdultLogin.json()).toMatchObject({ isMinor: false, isTestAccount: false });
    const newlyAdultCookie = newlyAdultLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const newlyAdultOptIn = await fetch(`${nextYearBaseUrl}/api/telemetry/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: newlyAdultCookie },
      body: JSON.stringify({ account: { quality: true, content: true } }),
    });
    expect(newlyAdultOptIn.status, environment.logs).toBe(200);
    expect(await newlyAdultOptIn.json()).toMatchObject({
      requiresChoice: false,
      isMinor: false,
      authorized: { diagnostics: true, quality: true, content: true },
    });
    expect(telemetryCapture?.requestCount()).toBe(0);
  }, 90_000);

  it('prepares test accounts idempotently through the self-hosted CLI without converting real accounts', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const args = [
      'create-test-account',
      '--email', 'cli-qa-account@example.test',
      '--password', 'a-cli-qa-account-password',
      '--birth-year', '1995',
      '--json',
    ];
    const first = JSON.parse(await environment.runCli(args)) as { accountId: string; email: string; birthYear: number; isTest: boolean };
    const second = JSON.parse(await environment.runCli(args)) as { accountId: string; email: string; birthYear: number; isTest: boolean };
    expect(first).toMatchObject({
      email: 'cli-qa-account@example.test',
      birthYear: 1995,
      isTest: true,
    });
    expect(second).toEqual(first);
    await expect(environment.runCli([
      'create-test-account',
      '--email', adminEmail,
      '--password', adminPassword,
      '--birth-year', '1990',
    ])).rejects.toThrow(/cannot be converted to a test account/);

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: first.email, password: 'a-cli-qa-account-password' }),
    });
    expect(login.status, environment.logs).toBe(200);
    const learnerCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect(await login.json()).toMatchObject({ accountId: first.accountId, isTestAccount: true });
    const project = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'CLI QA project',
        goal: { expectedKnowledge: 'Use a CLI-prepared account.', expectedCapabilities: 'Create an owned project.' },
      }),
    });
    expect(project.status, environment.logs).toBe(202);
    const preferences = await fetch(`${baseUrl}/api/telemetry/preferences`, { headers: { cookie: learnerCookie } });
    expect(await preferences.json()).toMatchObject({
      isTestAccount: true,
      authorized: { diagnostics: false, quality: false, content: false },
    });
    expect(telemetryCapture?.requestCount()).toBe(0);
  }, 60_000);


  it('authenticates an unverified self-hosted account and limits repeated password attempts', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const configuration = await fetch(`${baseUrl}/api/auth/config`);
    const authConfiguration = await configuration.json() as Record<string, unknown>;
    expect(authConfiguration).toMatchObject({
      deploymentMode: 'self-hosted',
      emailEnabled: false,
      usernameLoginEnabled: false,
      registrationOpen: false,
    });
    expect(authConfiguration).not.toHaveProperty('smtpUrl');
    expect(authConfiguration).not.toHaveProperty('smtpFrom');
    const closedRegistration = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'closed@example.test', password: 'a-closed-account-password', birthYear: 1990 }),
    });
    expect(closedRegistration.status).toBe(404);


    const current = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: adminCookie } });
    expect(await current.json()).toMatchObject({ email: adminEmail, isAdmin: true, emailVerified: false });

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: adminEmail, password: adminPassword }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get('set-cookie')).toContain('HttpOnly');
    expect(login.headers.get('set-cookie')).toContain('SameSite=Strict');
    // Plain HTTP (a self-hosted instance on a private network): the browser must be able to keep the cookie.
    expect(login.headers.get('set-cookie')).not.toContain('Secure');

    const behindHttpsProxy = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ identifier: adminEmail, password: adminPassword }),
    });
    expect(behindHttpsProxy.status).toBe(200);
    expect(behindHttpsProxy.headers.get('set-cookie')).toContain('; Secure');

    const failedAttempts: Response[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      failedAttempts.push(await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: adminEmail, password: 'incorrect-password' }),
      }));
    }
    expect(failedAttempts.map((response) => response.status)).toEqual([401, 401, 401, 401, 401]);
    const limited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: adminEmail, password: adminPassword }),
    });
    expect(limited.status).toBe(429);
  });

  it('creates learners without exposing their projects to each other or to the administrator', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');

    const shortPassword = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ email: 'short@example.test', password: 'too-short', birthYear: 1990 }),
    });
    expect(shortPassword.status).toBe(400);
    const created = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ email: 'learner@example.test', password: 'a-learner-test-password', birthYear: 1990 }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ email: 'learner@example.test', isAdmin: false, emailVerified: false });

    const accountsResponse = await fetch(`${baseUrl}/api/admin/accounts`, { headers: { cookie: adminCookie } });
    const accounts = await accountsResponse.json() as Array<Record<string, unknown>>;
    const learnerAccount = accounts.find((account) => account.email === 'learner@example.test');
    expect(learnerAccount).toMatchObject({ email: 'learner@example.test', isAdmin: false, isTest: false });
    expect(learnerAccount).not.toHaveProperty('passwordHash');
    expect(learnerAccount).not.toHaveProperty('projects');
    expect(learnerAccount).not.toHaveProperty('answers');

    const learnerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'learner@example.test', password: 'a-learner-test-password' }),
    });
    const learnerCookie = learnerLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect(learnerLogin.status).toBe(200);

    const initialGoal = {
      expectedKnowledge: 'How project ownership is enforced.',
      expectedCapabilities: 'Recognize an ownership leak.',
    };
    const ownedByLearner = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({ commandId: newCommandId(), topic: 'Private learner project', goal: initialGoal }),
    });
    expect(ownedByLearner.status).toBe(202);
    const { projectId } = await ownedByLearner.json() as { projectId: string };

    const ownedByAdmin = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'Private admin project',
        goal: { expectedKnowledge: 'How private data behaves.', expectedCapabilities: 'Spot accidental disclosure.' },
      }),
    });
    expect(ownedByAdmin.status).toBe(202);
    const { projectId: adminProjectId } = await ownedByAdmin.json() as { projectId: string };

    const learnerRead = await fetch(`${baseUrl}/api/projects/${adminProjectId}`, { headers: { cookie: learnerCookie } });
    const learnerStream = await fetch(`${baseUrl}/api/projects/${adminProjectId}/events?after=0`, { headers: { cookie: learnerCookie } });
    const adminRead = await fetch(`${baseUrl}/api/projects/${projectId}`, { headers: { cookie: adminCookie } });
    const unknownRead = await fetch(`${baseUrl}/api/projects/${randomUUID()}`, { headers: { cookie: adminCookie } });
    const [learnerError, streamError, adminError, unknownError] = await Promise.all([
      learnerRead.json(),
      learnerStream.json(),
      adminRead.json(),
      unknownRead.json(),
    ]);

    expect([learnerRead.status, learnerStream.status, adminRead.status, unknownRead.status]).toEqual([404, 404, 404, 404]);
    expect(learnerError).toEqual(unknownError);
    expect(streamError).toEqual(unknownError);
    expect(adminError).toEqual(unknownError);

    const learnerAdminAccess = await fetch(`${baseUrl}/api/admin/accounts`, { headers: { cookie: learnerCookie } });
    expect(learnerAdminAccess.status).toBe(403);
    const resetOutput = await environment.runCli(['reset-password', '--email', 'learner@example.test']);
    const newPassword = resetOutput.match(/New password: ([A-Za-z0-9_-]{32})/)?.[1];
    if (!newPassword) throw new Error('The CLI did not print a valid new password.');
    const revokedSession = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: learnerCookie } });
    expect(revokedSession.status).toBe(401);
    const oldPassword = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'learner@example.test', password: 'a-learner-test-password' }),
    });
    expect(oldPassword.status).toBe(401);
    const resetLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'learner@example.test', password: newPassword }),
    });
    expect(resetLogin.status).toBe(200);
  }, 60_000);
  it('lets a learner inspect and revoke browser sessions and change their password', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    if (!adminCookie) {
      const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: await createBootstrapCode(environment),
          email: 'session-test-admin@example.test',
          password: 'a-session-test-admin-password',
          birthYear: 1990,
        }),
      });
      expect(bootstrap.status).toBe(201);
      adminCookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    }
    const account = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ email: 'session-owner@example.test', password: 'a-session-test-password', birthYear: 1990 }),
    });
    expect(account.status).toBe(201);

    async function signIn(userAgent: string, password = 'a-session-test-password') {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': userAgent },
        body: JSON.stringify({ identifier: 'session-owner@example.test', password }),
      });
      return {
        response,
        cookie: response.headers.get('set-cookie')?.split(';', 1)[0] ?? '',
      };
    }

    const first = await signIn('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/135.0.0.0 Safari/537.36');
    const second = await signIn('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/136.0');
    expect([first.response.status, second.response.status]).toEqual([200, 200]);

    const securityResponse = await fetch(`${baseUrl}/api/account/security`, { headers: { cookie: first.cookie } });
    expect(securityResponse.status).toBe(200);
    const security = await securityResponse.json() as {
      sessions: Array<Record<string, unknown>>;
      events: Array<Record<string, unknown>>;
    };
    expect(security.sessions).toHaveLength(2);
    expect(security.sessions).toContainEqual(expect.objectContaining({
      browser: 'Firefox',
      device: 'Windows',
      current: false,
    }));
    expect(security.sessions).toContainEqual(expect.objectContaining({
      browser: 'Chrome',
      device: 'Linux',
      current: true,
    }));
    expect(security.sessions.every((entry) => !('ipAddress' in entry))).toBe(true);

    const project = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: first.cookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'Session stream',
        goal: { expectedKnowledge: 'Session security', expectedCapabilities: 'Revoke access' },
      }),
    });
    expect(project.status).toBe(202);
    const { projectId } = await project.json() as { projectId: string };
    const streamAbort = new AbortController();
    const stream = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=0`, {
      headers: { cookie: second.cookie },
      signal: streamAbort.signal,
    });
    expect(stream.status).toBe(200);
    if (!stream.body) throw new Error('Missing event stream.');
    const streamReader = stream.body.getReader();
    await streamReader.read();

    const secondSession = security.sessions.find((entry) => entry.browser === 'Firefox');
    if (typeof secondSession?.sessionId !== 'string') throw new Error('The browser session did not include its public identifier.');
    const revoked = await fetch(`${baseUrl}/api/account/sessions/${secondSession.sessionId}`, {
      method: 'DELETE',
      headers: { cookie: first.cookie },
    });
    expect(revoked.status).toBe(200);
    // A deadline, not a wait: the stream ends as soon as the revocation reaches it.
    const watchdog = Promise.withResolvers<never>();
    const watchdogTimer = setTimeout(() => watchdog.reject(new Error('Revoked event stream remained open.')), 20_000);
    try {
      await Promise.race([
        (async () => {
          while (!(await streamReader.read()).done) { /* drain events sent before revocation */ }
        })(),
        watchdog.promise,
      ]);
    } finally {
      clearTimeout(watchdogTimer);
      streamAbort.abort();
      await streamReader.cancel().catch(() => undefined);
    }
    const revokedAccess = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: second.cookie } });
    expect(revokedAccess.status).toBe(401);

    const third = await signIn('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Safari/605.1.15');
    expect(third.response.status).toBe(200);
    const changed = await fetch(`${baseUrl}/api/account/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: first.cookie },
      body: JSON.stringify({ currentPassword: 'a-session-test-password', newPassword: 'a-session-new-password' }),
    });
    expect(changed.status).toBe(200);
    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: first.cookie } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: third.cookie } })).status).toBe(401);
    expect((await signIn('Mozilla/5.0 Chrome/135.0.0.0')).response.status).toBe(401);
    const newLogin = await signIn('Mozilla/5.0 Chrome/135.0.0.0', 'a-session-new-password');
    expect(newLogin.response.status).toBe(200);

    const revokeAll = await fetch(`${baseUrl}/api/account/sessions`, {
      method: 'DELETE',
      headers: { cookie: first.cookie },
    });
    expect(revokeAll.status).toBe(200);
    expect(revokeAll.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: first.cookie } })).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: newLogin.cookie } })).status).toBe(401);
  }, 60_000);
  it('shows administrative resets and temporary-password access, then requires a new password', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    if (!adminCookie) {
      const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: await createBootstrapCode(environment),
          email: 'reset-test-admin@example.test',
          password: 'a-reset-test-admin-password',
          birthYear: 1990,
        }),
      });
      expect(bootstrap.status).toBe(201);
      adminCookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    }
    const account = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ email: 'reset-owner@example.test', password: 'a-reset-test-password', birthYear: 1990 }),
    });
    expect(account.status).toBe(201);

    const originalLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'reset-owner@example.test', password: 'a-reset-test-password' }),
    });
    const originalCookie = originalLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect(originalLogin.status).toBe(200);
    const resetOutput = await environment.runCli(['reset-password', '--email', 'reset-owner@example.test']);
    const temporaryPassword = resetOutput.match(/New password: ([A-Za-z0-9_-]{32})/)?.[1];
    if (!temporaryPassword) throw new Error('The CLI did not print a valid temporary password.');

    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: originalCookie } })).status).toBe(401);
    const temporaryLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 Chrome/135.0.0.0' },
      body: JSON.stringify({ identifier: 'reset-owner@example.test', password: temporaryPassword }),
    });
    expect(temporaryLogin.status).toBe(200);
    expect(await temporaryLogin.json()).toMatchObject({ passwordChangeRequired: true });
    const temporaryCookie = temporaryLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const temporaryHome = await fetch(`${baseUrl}/`, { headers: { cookie: temporaryCookie } });
    expect(temporaryHome.status).toBe(200);
    const temporaryHomeHtml = await temporaryHome.text();
    expect(temporaryHomeHtml).toContain('È richiesta una nuova password');
    expect(temporaryHomeHtml).toContain('href="/account"');
    expect((await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: temporaryCookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'Bloccato',
        goal: { expectedKnowledge: 'Perché serve una password.', expectedCapabilities: 'Aggiornare la password.' },
      }),
    })).status).toBe(401);

    const securityResponse = await fetch(`${baseUrl}/api/account/security`, { headers: { cookie: temporaryCookie } });
    expect(securityResponse.status).toBe(200);
    const security = await securityResponse.json() as { events: Array<{ eventType: string }> };
    expect(security.events.map((entry) => entry.eventType)).toEqual(expect.arrayContaining([
      'temporary_password_login',
      'operator_password_reset',
    ]));

    const passwordChange = await fetch(`${baseUrl}/api/account/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: temporaryCookie },
      body: JSON.stringify({ currentPassword: temporaryPassword, newPassword: 'a-reset-owner-new-password' }),
    });
    expect(passwordChange.status).toBe(200);
    expect(await (await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: temporaryCookie } })).json())
      .toMatchObject({ passwordChangeRequired: false });
    expect((await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: temporaryCookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'Attività dopo il cambio',
        goal: { expectedKnowledge: 'Come si crea un progetto.', expectedCapabilities: 'Creare un progetto.' },
      }),
    })).status).toBe(202);
    expect(environment.logs).not.toContain('reset-owner@example.test');
    expect(environment.logs).not.toContain('a-reset-test-password');
    expect(environment.logs).not.toContain(temporaryPassword);
  }, 60_000);
  it('deactivates accounts through the API and CLI without deleting learner projects', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    if (!adminCookie) {
      const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: await createBootstrapCode(environment),
          email: 'deactivation-test-admin@example.test',
          password: 'a-deactivation-test-admin-password',
          birthYear: 1990,
        }),
      });
      expect(bootstrap.status).toBe(201);
      adminCookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    }
    const account = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ email: 'deactivation-owner@example.test', password: 'a-deactivation-test-password', birthYear: 1990 }),
    });
    expect(account.status).toBe(201);
    const accountId = (await account.json() as { accountId: string }).accountId;

    async function signIn() {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'deactivation-owner@example.test', password: 'a-deactivation-test-password' }),
      });
      return {
        response,
        cookie: response.headers.get('set-cookie')?.split(';', 1)[0] ?? '',
      };
    }

    const initialLogin = await signIn();
    expect(initialLogin.response.status).toBe(200);
    const createdProject = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: initialLogin.cookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'Progetto da conservare',
        goal: { expectedKnowledge: 'Come si conserva un progetto.', expectedCapabilities: 'Riattivare un account.' },
      }),
    });
    expect(createdProject.status).toBe(202);
    const projectId = (await createdProject.json() as { projectId: string }).projectId;

    const deactivated = await fetch(`${baseUrl}/api/admin/accounts/${accountId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ active: false }),
    });
    expect(deactivated.status).toBe(200);
    expect(await deactivated.json()).toMatchObject({ active: false, isTest: false, deactivatedAt: expect.any(String) });
    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: initialLogin.cookie } })).status).toBe(401);
    expect((await signIn()).response.status).toBe(403);
    const rejectedWork = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: initialLogin.cookie },
      body: JSON.stringify({
        commandId: newCommandId(),
        topic: 'Attività durante la disattivazione',
        goal: { expectedKnowledge: 'Quando un account è disattivato.', expectedCapabilities: 'Riconoscere il blocco.' },
      }),
    });
    expect(rejectedWork.status).toBe(401);

    const reactivatedByApi = await fetch(`${baseUrl}/api/admin/accounts/${accountId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ active: true }),
    });
    expect(reactivatedByApi.status).toBe(200);
    expect(await reactivatedByApi.json()).toMatchObject({ active: true, deactivatedAt: null });
    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: initialLogin.cookie } })).status).toBe(401);
    const afterApiReactivation = await signIn();
    expect(afterApiReactivation.response.status).toBe(200);
    const projectsAfterApiReactivation = await fetch(`${baseUrl}/api/projects`, {
      headers: { cookie: afterApiReactivation.cookie },
    });
    expect(await projectsAfterApiReactivation.json()).toEqual([
      expect.objectContaining({ projectId }),
    ]);

    expect(await environment.runCli(['deactivate-account', '--email', 'deactivation-owner@example.test']))
      .toBe('Account deactivated.');
    expect((await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: afterApiReactivation.cookie } })).status).toBe(401);
    expect((await signIn()).response.status).toBe(403);
    expect(await environment.runCli(['reactivate-account', '--email', 'deactivation-owner@example.test']))
      .toBe('Account reactivated.');
    const afterCliReactivation = await signIn();
    expect(afterCliReactivation.response.status).toBe(200);
    expect(await (await fetch(`${baseUrl}/api/projects`, {
      headers: { cookie: afterCliReactivation.cookie },
    })).json()).toEqual([expect.objectContaining({ projectId })]);
    expect(environment.logs).not.toContain('deactivation-owner@example.test');
    expect(environment.logs).not.toContain('a-deactivation-test-password');
  }, 60_000);

  it('reports capabilities only to the instance administrator', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    expect((await fetch(`${baseUrl}/api/admin/capabilities`)).status).toBe(401);
    const administratorCookie = await ensureAdministrator(baseUrl, 'capabilities-admin@example.test');

    const learner = await request(baseUrl, '/api/admin/accounts', administratorCookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'capabilities-learner@example.test', password: 'a-capabilities-learner-password', birthYear: 1990 }),
    });
    expect(learner.status, environment.logs).toBe(201);
    const learnerLogin = await request(baseUrl, '/api/auth/login', undefined, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'capabilities-learner@example.test', password: 'a-capabilities-learner-password' }),
    });
    expect(learnerLogin.status).toBe(200);
    const learnerCookie = learnerLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect((await request(baseUrl, '/api/admin/capabilities', learnerCookie)).status).toBe(403);

    const client = new MentatClient({ baseUrl, fetch: (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('cookie', administratorCookie);
      return fetch(input, { ...init, headers });
    } });
    expect(await client.getCapabilities()).toMatchObject({ email: { available: false, reason: expect.any(String) } });
  });

  it('keeps the view disabled until the owner is enabled, and never lets an administrator read a learner view', async () => {
    const baseUrl = environment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const administratorCookie = await ensureAdministrator(baseUrl, 'tester-view-admin@example.test');
    const administratorSession = await request(baseUrl, '/api/auth/session', administratorCookie);
    expect(administratorSession.status).toBe(200);
    const admin = await administratorSession.json() as { accountId: string };

    const created = await request(baseUrl, '/api/admin/accounts', administratorCookie, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'tester-view-learner@example.test', password: 'a-long-learner-password', birthYear: 1990 }),
    });
    expect(created.status, environment.logs).toBe(201);
    const learner = await created.json() as { accountId: string; testerViewEnabled: boolean; isTest: boolean };
    expect(learner).toMatchObject({ testerViewEnabled: false, isTest: false });
    const accounts = await request(baseUrl, '/api/admin/accounts', administratorCookie);
    expect((await accounts.json() as Array<{ accountId: string; testerViewEnabled: boolean; isTest: boolean }>).find(
      (account) => account.accountId === learner.accountId,
    )).toMatchObject({ testerViewEnabled: false, isTest: false });

    const login = await request(baseUrl, '/api/auth/login', undefined, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'tester-view-learner@example.test', password: 'a-long-learner-password' }),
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

    const enabled = await request(baseUrl, `/api/admin/accounts/${learner.accountId}`, administratorCookie, {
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

    const attemptedTestConversion = await request(baseUrl, `/api/admin/accounts/${learner.accountId}`, administratorCookie, {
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
      administratorCookie,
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
    const disabledByAdmin = await request(baseUrl, `/api/admin/accounts/${learner.accountId}`, administratorCookie, {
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
  }, 120_000);

  it('registers managed learners only after one-time email verification and safely recovers passwords', async () => {
    const mail = await createSmtpCapture();
    const instant = new Date('2026-02-03T04:05:06.000Z');
    const clock = { now: () => new Date(instant) };
    let managedEnvironment: TestEnvironment | undefined;

    try {
      managedEnvironment = await createTestEnvironment({
        clock,
        startWeb: true,
        startWorker: false,
        deploymentMode: 'managed',
        telemetryDestination: telemetryCapture?.destination,
        smtp: { url: mail.url, from: 'no-reply@example.test', publicUrl: 'http://mentat.example.test' },
      });
      let baseUrl = managedEnvironment.baseUrl;
      if (!baseUrl) throw new Error('The test web server did not start.');

      const underageRegistration = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'underage@example.test', password: 'a-managed-test-password', birthYear: 2013 }),
      });
      expect(underageRegistration.status).toBe(400);

      const attemptedTestRegistration = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'managed-test-flag@example.test',
          password: 'a-managed-test-password',
          birthYear: 1990,
          isTest: true,
        }),
      });
      expect(attemptedTestRegistration.status).toBe(400);

      const registration = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'managed@example.test', password: 'a-managed-test-password', birthYear: 1990 }),
      });
      expect(registration.status, managedEnvironment.logs).toBe(202);
      expect(registration.headers.get('set-cookie')).toBeNull();
      expect(mail.messages).toHaveLength(1);
      expect(mail.messages[0]).toContain('http://mentat.example.test/verify-email?token=');
      const verificationToken = mail.messages[0]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!verificationToken) throw new Error('The verification email did not contain its one-time token.');

      const beforeVerification = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'managed@example.test', password: 'a-managed-test-password' }),
      });
      expect(beforeVerification.status).toBe(403);

      const verificationAttempts = await Promise.all([1, 2].map(() => fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: verificationToken }),
      })));
      const verificationErrors = await Promise.all(verificationAttempts.map((response) => response.clone().json()));
      expect(verificationAttempts.map((response) => response.status).sort(), JSON.stringify(verificationErrors)).toEqual([200, 400]);
      const reusedVerification = await fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: verificationToken }),
      });
      expect(reusedVerification.status).toBe(400);

      const authenticated = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'managed@example.test', password: 'a-managed-test-password' }),
      });
      expect(authenticated.status).toBe(200);
      const managedCookie = authenticated.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
      const managedPreferences = await fetch(`${baseUrl}/api/telemetry/preferences`, { headers: { cookie: managedCookie } });
      expect(await managedPreferences.json()).toMatchObject({
        deploymentMode: 'managed',
        destination: telemetryCapture?.destination,
        requiresChoice: true,
        canConfigureInstance: false,
        choices: {
          account: { diagnostics: true, quality: true, content: false },
          instance: null,
        },
        authorized: { diagnostics: false, quality: false, content: false },
      });
      const managedOptOut = await fetch(`${baseUrl}/api/telemetry/preferences`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: managedCookie },
        body: JSON.stringify({ account: { diagnostics: true, quality: false, content: false } }),
      });
      expect(managedOptOut.status, managedEnvironment.logs).toBe(200);
      expect(await managedOptOut.json()).toMatchObject({
        requiresChoice: false,
        authorized: { diagnostics: true, quality: false, content: false },
      });
      const managedOptIn = await fetch(`${baseUrl}/api/telemetry/preferences`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: managedCookie },
        body: JSON.stringify({ account: { diagnostics: true, quality: true, content: true } }),
      });
      expect(managedOptIn.status, managedEnvironment.logs).toBe(200);
      expect(await managedOptIn.json()).toMatchObject({
        requiresChoice: false,
        authorized: { diagnostics: true, quality: true, content: true },
      });
      await expect(managedEnvironment.runCli([
        'create-test-account',
        '--email', 'managed-qa@example.test',
        '--password', 'a-managed-qa-password',
        '--birth-year', '1995',
      ])).rejects.toThrow(/only available in self-hosted mode/);
      const oldCookie = authenticated.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
      const resetRequest = await fetch(`${baseUrl}/api/auth/password-reset-requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'managed@example.test' }),
      });
      const unknownResetRequest = await fetch(`${baseUrl}/api/auth/password-reset-requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'unknown@example.test' }),
      });
      expect(resetRequest.status).toBe(202);
      expect(unknownResetRequest.status).toBe(202);
      expect(await resetRequest.json()).toEqual(await unknownResetRequest.json());
      expect(mail.messages).toHaveLength(2);
      const expiredToken = mail.messages[1]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!expiredToken) throw new Error('The reset email did not contain its one-time token.');

      instant.setTime(instant.getTime() + 31 * 60 * 1000);
      await managedEnvironment.restart();
      baseUrl = managedEnvironment.baseUrl;
      if (!baseUrl) throw new Error('The test web server did not restart.');
      const expiredReset = await fetch(`${baseUrl}/api/auth/password-resets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: expiredToken, password: 'a-new-expired-password' }),
      });
      expect(expiredReset.status).toBe(400);

      await fetch(`${baseUrl}/api/auth/password-reset-requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'managed@example.test' }),
      });
      expect(mail.messages).toHaveLength(3);
      const currentToken = mail.messages[2]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!currentToken) throw new Error('The reset email did not contain its one-time token.');
      const newPasswords = ['a-managed-password-one', 'a-managed-password-two'];
      const completions = await Promise.all(newPasswords.map((password) => fetch(`${baseUrl}/api/auth/password-resets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: currentToken, password }),
      })));
      expect(completions.map((response) => response.status).sort()).toEqual([200, 400]);

      const oldSession = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: oldCookie } });
      expect(oldSession.status).toBe(401);
      const rejectedPassword = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'managed@example.test', password: 'a-managed-test-password' }),
      });
      expect(rejectedPassword.status).toBe(401);

      const winnerIndex = completions.findIndex((response) => response.status === 200);
      const acceptedPassword = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'managed@example.test', password: newPasswords[winnerIndex] }),
      });
      expect(acceptedPassword.status).toBe(200);
      const reusedReset = await fetch(`${baseUrl}/api/auth/password-resets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: currentToken, password: 'a-reused-reset-password' }),
      });
      expect(reusedReset.status).toBe(400);

      const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'A'.repeat(43), email: 'admin@example.test', password: 'a-managed-admin-password' }),
      });
      expect(bootstrap.status).toBe(404);
      const expiredRegistration = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'expired@example.test', password: 'a-managed-expired-password', birthYear: 1990 }),
      });
      expect(expiredRegistration.status).toBe(202);
      const expiredVerificationToken = mail.messages[3]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!expiredVerificationToken) throw new Error('The verification email did not contain its one-time token.');
      instant.setTime(instant.getTime() + 31 * 60 * 1000);
      await managedEnvironment.restart();
      baseUrl = managedEnvironment.baseUrl;
      if (!baseUrl) throw new Error('The managed web server did not restart.');
      const expiredVerification = await fetch(`${baseUrl}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: expiredVerificationToken }),
      });
      expect(expiredVerification.status).toBe(400);
    } finally {
      await managedEnvironment?.close();
      await mail.close();
    }
  }, 180_000);

  it('refuses to start in managed mode without SMTP delivery', async () => {
    await expect(createTestEnvironment({
      startWeb: true,
      startWorker: false,
      deploymentMode: 'managed',
    })).rejects.toThrow(/Managed deployment requires SMTP configuration/);
  }, 90_000);
});

// One self-hosted instance with SMTP and username aliases: the first test bootstraps and verifies its owner (with a
// username), the second signs in with that username (an intended chain).
describe('self-hosted instance with SMTP and username aliases', () => {
  let mail: SmtpCapture;
  let smtpEnvironment: TestEnvironment | undefined;

  beforeAll(async () => {
    mail = await createSmtpCapture();
    try {
      smtpEnvironment = await createTestEnvironment({
        allowUsernames: true,
        startWeb: true,
        startWorker: false,
        smtp: { url: mail.url, from: 'no-reply@example.test', publicUrl: 'http://mentat.example.test' },
      });
    } catch (error) {
      await mail.close();
      throw error;
    }
  }, 90_000);

  afterAll(async () => {
    await smtpEnvironment?.close();
    await mail?.close();
  }, 30_000);

  it('requires email verification before a self-hosted bootstrap account can sign in when SMTP is configured', async () => {
    if (!smtpEnvironment) throw new Error('The SMTP test environment did not start.');
    const baseUrl = smtpEnvironment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: await createBootstrapCode(smtpEnvironment),
        email: 'owner@example.test',
        username: 'owner',
        password: 'a-bootstrap-test-password',
        birthYear: 1990,
      }),
    });
    expect(bootstrap.status, smtpEnvironment.logs).toBe(202);
    expect(bootstrap.headers.get('set-cookie')).toBeNull();
    expect(mail.messages).toHaveLength(1);
    const verificationToken = mail.messages[0]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
    if (!verificationToken) throw new Error('The verification email did not contain its one-time token.');

    const beforeVerification = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'owner@example.test', password: 'a-bootstrap-test-password' }),
    });
    expect(beforeVerification.status).toBe(403);
    const verified = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: verificationToken }),
    });
    expect(verified.status, await verified.clone().text()).toBe(200);
    const afterVerification = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'owner@example.test', password: 'a-bootstrap-test-password' }),
    });
    expect(afterVerification.status).toBe(200);
  });

  it('allows self-hosted username aliases only when configured', async () => {
    if (!smtpEnvironment) throw new Error('The SMTP test environment did not start.');
    const baseUrl = smtpEnvironment.baseUrl;
    if (!baseUrl) throw new Error('The test web server did not start.');
    // The owner bootstrapped with the username `owner` and verified its email in the previous test.
    const ownerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'OWNER', password: 'a-bootstrap-test-password' }),
    });
    expect(ownerLogin.status).toBe(200);
    expect(await ownerLogin.json()).toMatchObject({ username: 'owner' });
    const ownerCookie = ownerLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';

    const learner = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie },
      body: JSON.stringify({
        email: 'learner@example.test',
        username: 'learner',
        password: 'a-learner-test-password',
        birthYear: 1990,
      }),
    });
    expect(learner.status, smtpEnvironment.logs).toBe(201);
    // With SMTP configured the learner verifies its email before signing in.
    expect(mail.messages).toHaveLength(2);
    const learnerToken = mail.messages[1]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
    if (!learnerToken) throw new Error('The verification email did not contain its one-time token.');
    const learnerVerification = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: learnerToken }),
    });
    expect(learnerVerification.status, await learnerVerification.clone().text()).toBe(200);
    const learnerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'learner', password: 'a-learner-test-password' }),
    });
    expect(learnerLogin.status).toBe(200);
    expect(smtpEnvironment.logs).not.toContain('owner@example.test');
    expect(smtpEnvironment.logs).not.toContain('learner@example.test');
    expect(smtpEnvironment.logs).not.toContain('a-bootstrap-test-password');
    expect(smtpEnvironment.logs).not.toContain('a-learner-test-password');
  });
});
