import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { proposalSettled } from '../../packages/testing/src/browser';
import { busyAnswer, resumeAsStartedBeforeT24 } from './support/pre-t24-verification';

interface ControlledProvider {
  readonly endpoint: string;
  readonly started: Promise<void>;
  release(): void;
  close(): Promise<void>;
}

async function startInterruptedProvider(): Promise<ControlledProvider> {
  const startedState = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let requests = 0;
  const server = createServer((request, response: ServerResponse) => {
    void (async () => {
      for await (const chunk of request) void chunk;
      requests += 1;
      // T24: the first request is refused as busy, so the verification is requeued and can be put in its pre-T24 form.
      if (requests === 1) {
        busyAnswer(response);
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({
        id: 'browser-controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'browser-test-model',
        choices: [{ index: 0, delta: { content: 'Browser partial response survives reconnect.' }, finish_reason: null }],
      })}\n\n`);
      startedState.resolve();
      await gate.promise;
      response.destroy();
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The browser provider did not bind a TCP port.');
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    started: startedState.promise,
    release: () => gate.resolve(),
    close: async () => {
      gate.resolve();
      const closed = Promise.withResolvers<void>();
      server.close((error) => error ? closed.reject(error) : closed.resolve());
      await closed.promise;
    },
  };
}

async function waitForSavedWorkText(page: Page, projectId: string, afterSeq: number, expected: string): Promise<void> {
  await page.evaluate(({ projectId, afterSeq, expected }) => {
    const completion = Promise.withResolvers<void>();
    const source = new EventSource(
      `/api/projects/${encodeURIComponent(projectId)}/events?after=${encodeURIComponent(String(afterSeq))}&protocol=1`,
      { withCredentials: true },
    );
    let text = '';
    let lastPayload = 'none';
    const timeout = window.setTimeout(() => {
      source.close();
      completion.reject(new Error(`The persisted provider text was not replayed; last event: ${lastPayload}.`));
    }, 15_000);
    source.addEventListener('provisional', (event) => {
      if (!(event instanceof MessageEvent)) return;
      let payload: unknown;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      lastPayload = JSON.stringify(payload);
      if (typeof payload !== 'object' || payload === null || !('kind' in payload) ||
          !('text' in payload) || typeof payload.text !== 'string') return;
      if (payload.kind === 'work_snapshot') {
        text = payload.text;
      } else if (payload.kind === 'work_delta' && 'position' in payload &&
          typeof payload.position === 'number') {
        if (payload.position === 0) text = payload.text;
        else if (payload.position === text.length) text += payload.text;
      }
      if (text === expected) {
        window.clearTimeout(timeout);
        source.close();
        completion.resolve();
      }
    });
    return completion.promise;
  }, { projectId, afterSeq, expected });
}

test('an owner resumes an uncertain project command and persisted provider text', async ({ page }) => {
  let controlledProvider: ControlledProvider | undefined;
  try {
    const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
    if (!code) throw new Error('The e2e harness did not provide a bootstrap token.');

    await page.goto('/bootstrap');
    await expect(page.getByTestId('bootstrap-submit')).toBeEnabled();
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('browser-f18@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-f18-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/', { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Prima scelta sulla telemetria' })).toBeVisible();
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();

    // Another tab sends an independent project. Its late acknowledgement must not erase the uncertain command.
    const other = await page.context().newPage();
    await other.goto('/');
    await other.getByLabel('Argomento').fill('Altro progetto');
    await other.getByLabel('Cosa ti aspetti di sapere?').fill('Tenere distinti i due progetti.');
    await other.getByLabel('Cosa ti aspetti di saper fare?').fill('Confermare il primo progetto.');
    const delayed = Promise.withResolvers<void>();
    await other.route('**/api/projects', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await delayed.promise;
      await route.continue();
    });
    const sent = other.waitForRequest((request) => request.url().endsWith('/api/projects') && request.method() === 'POST');
    await other.getByTestId('create-project').click();
    await sent;

    const interruptedCommandIds: string[] = [];
    await page.route('**/api/projects', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const input = route.request().postDataJSON() as { commandId: string };
      interruptedCommandIds.push(input.commandId);
      await route.fetch();
      await route.abort('failed');
    });
    await page.getByLabel('Argomento').fill('Progetto ripreso dopo arresto');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Ripetere una richiesta senza duplicare effetti.');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Riconciliare una ricevuta incerta.');
    const interruptedPost = page.waitForEvent('requestfailed', (request) =>
      new URL(request.url()).pathname === '/api/projects' && request.method() === 'POST',
    );
    await page.getByTestId('create-project').click();
    await interruptedPost;
    delayed.resolve();
    await expect(other.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: 'Altro progetto', exact: true })).toBeVisible();
    await other.close();
    expect(interruptedCommandIds).toHaveLength(1);

    await page.reload();
    await expect(page.getByLabel('Argomento')).toHaveValue('Progetto ripreso dopo arresto');
    await expect(page.getByLabel('Cosa ti aspetti di sapere?')).toHaveValue('Ripetere una richiesta senza duplicare effetti.');
    await expect(page.getByLabel('Cosa ti aspetti di saper fare?')).toHaveValue('Riconciliare una ricevuta incerta.');
    await expect(page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: 'Progetto ripreso dopo arresto', exact: true })).toHaveCount(1);
    await page.unroute('**/api/projects');
    const resumedRequest = page.waitForRequest((request) =>
      new URL(request.url()).pathname === '/api/projects' && request.method() === 'POST',
    );
    const resumedResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/projects') && response.request().method() === 'POST',
    );
    await page.getByTestId('create-project').click();
    const resumedCommand = await resumedRequest;
    const resumedReceipt = await (await resumedResponse).json() as { commandId: string; projectId: string; seq: number };
    expect(resumedCommand.postDataJSON()).toMatchObject({ commandId: interruptedCommandIds[0] });
    expect(resumedReceipt.commandId).toBe(interruptedCommandIds[0]);
    await expect(page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: 'Progetto ripreso dopo arresto', exact: true })).toHaveCount(1);
    await expect(page.getByTestId(`project-workspace-${resumedReceipt.projectId}`)).toContainText('In preparazione');
    const resumedHistory = await page.evaluate(async (projectId) =>
      (await fetch(`/api/projects/${projectId}/events/history?limit=100`)).json() as Promise<{
        events: { type: string }[];
      }>,
    resumedReceipt.projectId);
    expect(resumedHistory.events.filter((event) => event.type === 'project_creation_accepted')).toHaveLength(1);

    await proposalSettled(page, resumedReceipt.projectId);
    controlledProvider = await startInterruptedProvider();
    const setup = await page.evaluate(async ({ endpoint, projectId }) => {
      const credentialResponse = await fetch('/api/admin/credentials', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }),
      });
      const credential = await credentialResponse.json() as { credentialId: string };
      const configurationResponse = await fetch('/api/models/configurations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          role: 'exercise_generator',
          provider: 'openai-compatible',
          api: 'openai-completions',
          accessMode: 'local',
          model: 'browser-test-model',
          endpointCredentialId: credential.credentialId,
          apiKeyCredentialId: null,
          parameters: { reasoningEffort: 'medium' },
        }),
      });
      const configuration = await configurationResponse.json() as { modelConfigId: string };
      const projectResponse = await fetch(`/api/projects/${projectId}`);
      const project = await projectResponse.json() as { asOfSeq: number };
      const verificationResponse = await fetch('/api/models/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          role: 'exercise_generator',
          modelConfigId: configuration.modelConfigId,
          approved: true,
          projectId,
        }),
      });
      const verification = await verificationResponse.json() as { verificationId: string };
      return {
        credentialStatus: credentialResponse.status,
        configurationStatus: configurationResponse.status,
        verificationStatus: verificationResponse.status,
        verificationId: verification.verificationId,
        projectAsOfSeq: project.asOfSeq,
      };
    }, { endpoint: controlledProvider.endpoint, projectId: resumedReceipt.projectId });
    expect(setup).toMatchObject({ credentialStatus: 200, configurationStatus: 201, verificationStatus: 202 });
    await resumeAsStartedBeforeT24(setup.verificationId);

    await controlledProvider.started;
    await expect(page.getByText('Browser partial response survives reconnect.')).toBeVisible();
    await waitForSavedWorkText(page, resumedReceipt.projectId, setup.projectAsOfSeq, 'Browser partial response survives reconnect.');
    await page.reload();
    await waitForSavedWorkText(page, resumedReceipt.projectId, setup.projectAsOfSeq, 'Browser partial response survives reconnect.');
    await expect(page.getByText('Browser partial response survives reconnect.')).toBeVisible();

    controlledProvider.release();
    await expect(page.getByRole('status').filter({ hasText: 'Risposta interrotta. Ultimo testo salvato e recuperabile.' })).toBeVisible();
    await expect.poll(async () => page.evaluate(async (verificationId) => {
      const response = await fetch(`/api/models/verify/${verificationId}`);
      const payload: unknown = await response.json().catch(() => null);
      if (typeof payload === 'object' && payload !== null && 'status' in payload && typeof payload.status === 'string') {
        return payload.status;
      }
      return `http_${response.status}`;
    }, setup.verificationId)).toMatch(/^(failed|uncertain)$/);
    const interruption = await page.evaluate(async (verificationId) => {
      const response = await fetch(`/api/models/verify/${verificationId}`);
      return await response.json() as { interruptedResponse: { text: string } | null };
    }, setup.verificationId);
    expect(interruption.interruptedResponse).toMatchObject({ text: 'Browser partial response survives reconnect.' });
    const finalProject = await page.evaluate(async (projectId) => {
      const response = await fetch(`/api/projects/${projectId}`);
      return await response.json() as { asOfSeq: number };
    }, resumedReceipt.projectId);
    expect(finalProject.asOfSeq).toBe(setup.projectAsOfSeq);
  } finally {
    await controlledProvider?.close();
  }
});
