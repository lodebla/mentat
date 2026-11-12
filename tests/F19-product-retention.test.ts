import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;

describe('product history across technical retention', () => {
  afterAll(async () => { await environment?.close(); }, 30_000);

  it('retains the snapshot, facts and command receipt with telemetry disabled after expiry and restart', async () => {
    let now = new Date('2026-01-02T03:04:05.000Z');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    let cookie = '';
    const client = () => new MentatClient({
      baseUrl: environment.baseUrl!,
      fetch: async (input, init = {}) => {
        const headers = new Headers(init.headers);
        if (cookie) headers.set('cookie', cookie);
        const response = await fetch(input, { ...init, headers });
        const setCookie = response.headers.get('set-cookie');
        if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
        return response;
      },
    });
    const api = client();
    const code = await createBootstrapCode(environment);
    await api.bootstrap({ code, email: 'retention@example.test', password: 'a-long-test-password', birthYear: 1990 });
    await api.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
    const command = { commandId: newCommandId(), topic: 'Durable learning', goal: { expectedKnowledge: 'Remember facts', expectedCapabilities: 'Apply facts' } };
    const receipt = await api.createProject(command);
    let snapshot = await api.getProject(receipt.projectId);
    for (let i = 0; i < 100 && snapshot.status !== 'ready'; i += 1) {
      // The worker is a separate process; its completion cannot be driven by fake timers.
      await delay(100);
      snapshot = await api.getProject(receipt.projectId);
    }
    expect(snapshot.status).toBe('ready');
    const history = await api.getProjectEventHistory(receipt.projectId);
    expect(await api.createProject(command)).toEqual(receipt);
    now = new Date(now.getTime() + 91 * 86_400_000);
    await environment.restart();
    cookie = '';
    const resumed = client();
    await resumed.login({ identifier: 'retention@example.test', password: 'a-long-test-password' });
    await environment.runCli(['retention', 'apply']);
    expect(await resumed.createProject(command)).toEqual(receipt);
    expect(await resumed.getProject(receipt.projectId)).toEqual(snapshot);
    expect(await resumed.getProjectEventHistory(receipt.projectId)).toEqual(history);
  }, 90_000);
});
