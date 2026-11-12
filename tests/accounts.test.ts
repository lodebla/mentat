import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let adminCookie = '';
let adminEmail = '';
let adminPassword = '';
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
describe('account bootstrap and ownership', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowInsecureCookies: false });
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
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
        body: JSON.stringify({ code: firstCode, email: 'first@example.test', password: 'a-first-test-password' }),
      }),
      fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: secondCode, email: 'second@example.test', password: 'a-second-test-password' }),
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
      body: JSON.stringify({ email: 'closed@example.test', password: 'a-closed-account-password' }),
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
    expect(login.headers.get('set-cookie')).toContain('Secure');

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
      body: JSON.stringify({ email: 'short@example.test', password: 'too-short' }),
    });
    expect(shortPassword.status).toBe(400);
    const created = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ email: 'learner@example.test', password: 'a-learner-test-password' }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ email: 'learner@example.test', isAdmin: false, emailVerified: false });

    const accountsResponse = await fetch(`${baseUrl}/api/admin/accounts`, { headers: { cookie: adminCookie } });
    const accounts = await accountsResponse.json() as Array<Record<string, unknown>>;
    expect(accounts).toHaveLength(2);
    expect(accounts[1]).not.toHaveProperty('passwordHash');
    expect(accounts[1]).not.toHaveProperty('projects');
    expect(accounts[1]).not.toHaveProperty('answers');

    const learnerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'learner@example.test', password: 'a-learner-test-password' }),
    });
    const learnerCookie = learnerLogin.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect(learnerLogin.status).toBe(200);

    const ownedByLearner = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: learnerCookie },
      body: JSON.stringify({ commandId: newCommandId(), name: 'Private learner project' }),
    });
    expect(ownedByLearner.status).toBe(202);
    const { projectId } = await ownedByLearner.json() as { projectId: string };

    const ownedByAdmin = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ commandId: newCommandId(), name: 'Private admin project' }),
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
  });
  it('allows self-hosted username aliases only when configured', async () => {
    const usernameEnvironment = await createTestEnvironment({
      allowUsernames: true,
      allowInsecureCookies: true,
      startWeb: true,
      startWorker: false,
    });
    try {
      const baseUrl = usernameEnvironment.baseUrl;
      if (!baseUrl) throw new Error('The test web server did not start.');
      const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: await createBootstrapCode(usernameEnvironment),
          email: 'owner@example.test',
          username: 'owner',
          password: 'a-bootstrap-test-password',
        }),
      });
      expect(bootstrap.status).toBe(201);
      const ownerCookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';

      const ownerLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'OWNER', password: 'a-bootstrap-test-password' }),
      });
      expect(ownerLogin.status).toBe(200);
      expect(await ownerLogin.json()).toMatchObject({ username: 'owner' });

      const learner = await fetch(`${baseUrl}/api/admin/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: ownerCookie },
        body: JSON.stringify({
          email: 'learner@example.test',
          username: 'learner',
          password: 'a-learner-test-password',
        }),
      });
      expect(learner.status).toBe(201);
      const learnerLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: 'learner', password: 'a-learner-test-password' }),
      });
      expect(learnerLogin.status).toBe(200);
    } finally {
      await usernameEnvironment.close();
    }
  });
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
        smtp: { url: mail.url, from: 'no-reply@example.test', publicUrl: 'http://mentat.example.test' },
      });
      let baseUrl = managedEnvironment.baseUrl;
      if (!baseUrl) throw new Error('The test web server did not start.');

      const registration = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'managed@example.test', password: 'a-managed-test-password' }),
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
        body: JSON.stringify({ email: 'expired@example.test', password: 'a-managed-expired-password' }),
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

  it('requires email verification before a self-hosted bootstrap account can sign in when SMTP is configured', async () => {
    const mail = await createSmtpCapture();
    const smtpEnvironment = await createTestEnvironment({
      startWeb: true,
      startWorker: false,
      smtp: { url: mail.url, from: 'no-reply@example.test', publicUrl: 'http://mentat.example.test' },
    });
    try {
      const baseUrl = smtpEnvironment.baseUrl;
      if (!baseUrl) throw new Error('The test web server did not start.');
      const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: await createBootstrapCode(smtpEnvironment),
          email: 'owner@example.test',
          password: 'a-bootstrap-test-password',
        }),
      });
      expect(bootstrap.status).toBe(202);
      expect(bootstrap.headers.get('set-cookie')).toBeNull();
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
    } finally {
      await smtpEnvironment.close();
      await mail.close();
    }
  }, 90_000);

  it('refuses to start in managed mode without SMTP delivery', async () => {
    await expect(createTestEnvironment({
      startWeb: true,
      startWorker: false,
      deploymentMode: 'managed',
    })).rejects.toThrow(/Managed deployment requires SMTP configuration/);
  }, 90_000);
});
