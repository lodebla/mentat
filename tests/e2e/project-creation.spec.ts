import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

interface ControlledProvider {
  readonly endpoint: string;
  readonly started: Promise<void>;
  release(): void;
  close(): Promise<void>;
}

async function startInterruptedProvider(): Promise<ControlledProvider> {
  let markStarted: () => void = () => undefined;
  let release: () => void = () => undefined;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const server = createServer((request, response: ServerResponse) => {
    void (async () => {
      for await (const chunk of request) void chunk;
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({
        id: 'browser-controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'browser-test-model',
        choices: [{ index: 0, delta: { content: 'Browser partial response survives reconnect.' }, finish_reason: null }],
      })}\n\n`);
      markStarted();
      await gate;
      response.destroy();
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The browser provider did not bind a TCP port.');
  return {
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    started,
    release,
    close: async () => {
      release();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}
async function waitForSavedWorkText(page: Page, projectId: string, afterSeq: number, expected: string): Promise<void> {
  await page.evaluate(({ projectId, afterSeq, expected }) => new Promise<void>((resolve, reject) => {
    const source = new EventSource(
      `/api/projects/${encodeURIComponent(projectId)}/events?after=${encodeURIComponent(String(afterSeq))}&protocol=1`,
      { withCredentials: true },
    );
    let text = '';
    let lastPayload = 'none';
    const timeout = window.setTimeout(() => {
      source.close();
      reject(new Error(`The persisted provider text was not replayed; last event: ${lastPayload}.`));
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
        resolve();
      }
    });
  }), { projectId, afterSeq, expected });
}

test('a self-hosted administrator manages an account and only an enabled owner sees the tester panel', async ({ page, browser }, testInfo) => {
  const consoleRecords: string[] = [];
  const networkRecords: string[] = [];

  let mirror: Page | undefined;
  let learnerContext: BrowserContext | undefined;
  let releaseProjectEvents: () => void = () => undefined;
  let controlledProvider: ControlledProvider | undefined;
  const redact = (text: string) => text.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
  page.on('console', (message) => {
    consoleRecords.push(JSON.stringify({ type: message.type(), text: redact(message.text()) }));
  });
  page.on('pageerror', (error) => {
    consoleRecords.push(JSON.stringify({ type: 'pageerror', text: redact(error.message) }));
  });
  page.on('response', (response) => {
    const { pathname } = new URL(response.url());
    networkRecords.push(JSON.stringify({
      method: response.request().method(),
      path: pathname,
      status: response.status(),
    }));
  });
  page.on('requestfailed', (request) => {
    const { pathname } = new URL(request.url());
    networkRecords.push(JSON.stringify({
      method: request.method(),
      path: pathname,
      failure: request.failure()?.errorText,
    }));
  });

  try {
    const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
    if (!code) throw new Error('The e2e harness did not provide a bootstrap token.');

    await page.goto('/bootstrap');
    await expect(page.getByTestId('bootstrap-submit')).toBeEnabled();
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/', { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Prima scelta sulla telemetria' })).toBeVisible();
    await expect(page.getByText(/Informativa telemetry-v1/)).toBeVisible();
    await expect(page.getByText(/Errori ed eccezioni/)).toBeVisible();
    await expect(page.getByText(/Dati aggregati senza testi/)).toBeVisible();
    await expect(page.getByText(/Risposte con verdetto/)).toBeVisible();
    await expect(page.getByText(/nessuna configurata; nessun dato telemetrico viene inviato/)).toBeVisible();
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();

    const mirrorPage = await page.context().newPage();
    mirror = mirrorPage;
    await mirrorPage.goto('/');
    await expect(mirrorPage.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    await page.bringToFront();

    let openProjectEvents: () => void = () => undefined;
    let resolveProjectEventsContinued: () => void = () => undefined;
    const projectEventsGate = new Promise<void>((resolve) => { openProjectEvents = resolve; });
    const projectEventsContinued = new Promise<void>((resolve) => { resolveProjectEventsContinued = resolve; });
    releaseProjectEvents = openProjectEvents;
    await page.route('**/api/projects/*/events*', async (route) => {
      await projectEventsGate;
      await route.continue();
      resolveProjectEventsContinued();
    });
    await page.getByLabel('Argomento').fill('Progetto Playwright');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Come un log replicato resta coerente.');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Diagnosticare uno split brain.');
    const acceptedResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/projects') && response.request().method() === 'POST',
    );
    await page.getByTestId('create-project').click();
    const response = await acceptedResponse;
    expect(response.status()).toBe(202);
    const receipt = await response.json() as {
      status: string;
      commandId: string;
      projectId: string;
      refs: { projectId: string };
      seq: number;
    };
    expect(receipt).toMatchObject({ status: 'accepted', refs: { projectId: receipt.projectId }, seq: 1 });
    await expect(page.getByRole('status')).toContainText('Comando accettato. Creazione del progetto in corso.');
    await expect(page.getByRole('listitem')).toHaveCount(0);

    openProjectEvents();
    await projectEventsContinued;
    await page.unroute('**/api/projects/*/events*');
    await expect(page.getByRole('status')).toContainText('Progetto creato: Progetto Playwright.');
    await expect(page.getByRole('listitem')).toContainText('Pronto');
    await expect(page.getByRole('listitem')).toContainText('Come un log replicato resta coerente.');
    await expect(page.getByRole('listitem')).toContainText('Diagnosticare uno split brain.');
    await mirrorPage.bringToFront();
    await mirrorPage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(mirrorPage.getByRole('listitem')).toContainText('Pronto');
    await expect(mirrorPage.getByRole('listitem')).toContainText('Come un log replicato resta coerente.');
    await expect(mirrorPage.getByRole('listitem')).toContainText('Diagnosticare uno split brain.');
    const interruptedCommandIds: string[] = [];
    await page.route('**/api/projects', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const input = route.request().postDataJSON() as { commandId: string };
      interruptedCommandIds.push(input.commandId);
      if (interruptedCommandIds.length === 1) {
        await route.fetch();
        await route.abort('failed');
      } else {
        await route.continue();
      }
    });
    await page.getByLabel('Argomento').fill('Progetto ripreso dopo arresto');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Ripetere una richiesta senza duplicare effetti.');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Riconciliare una ricevuta incerta.');
    const interruptedPost = page.waitForEvent('requestfailed', (request) =>
      new URL(request.url()).pathname === '/api/projects' && request.method() === 'POST',
    );
    await page.getByTestId('create-project').click();
    await interruptedPost;
    const persistedPending = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((candidate) => candidate.startsWith('mentat.pending-project-command.'));
      return key ? JSON.parse(localStorage.getItem(key) ?? 'null') as unknown : null;
    });
    expect(persistedPending).toMatchObject({
      commandId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
    });
    expect(persistedPending).toMatchObject({
      commandId: interruptedCommandIds[0],
      topic: 'Progetto ripreso dopo arresto',
      goal: {
        expectedKnowledge: 'Ripetere una richiesta senza duplicare effetti.',
        expectedCapabilities: 'Riconciliare una ricevuta incerta.',
      },
    });
    const resumedCursors = new Map<string, number>();
    await page.route('**/api/projects/*/events*', async (route) => {
      const eventUrl = new URL(route.request().url());
      const projectPath = /^\/api\/projects\/([^/]+)\/events$/.exec(eventUrl.pathname);
      if (projectPath && eventUrl.searchParams.has('after')) {
        resumedCursors.set(projectPath[1]!, Number(eventUrl.searchParams.get('after')));
      }
      await route.continue();
    });
    await page.reload();
    const pendingAfterReload = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((candidate) => candidate.startsWith('mentat.pending-project-command.'));
      return key ? localStorage.getItem(key) : null;
    });
    expect(pendingAfterReload).not.toBeNull();
    await expect(page.getByLabel('Argomento')).toHaveValue('Progetto ripreso dopo arresto');
    await expect(page.getByLabel('Cosa ti aspetti di sapere?')).toHaveValue('Ripetere una richiesta senza duplicare effetti.');
    await expect(page.getByLabel('Cosa ti aspetti di saper fare?')).toHaveValue('Riconciliare una ricevuta incerta.');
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
    expect(interruptedCommandIds).toHaveLength(1);
    expect(resumedCommand.postDataJSON()).toMatchObject({ commandId: interruptedCommandIds[0] });
    expect(resumedReceipt.commandId).toBe(interruptedCommandIds[0]);
    const resumedSnapshotSeq = await page.evaluate(async (projectId) => {
      const response = await fetch(`/api/projects/${projectId}`);
      const snapshot: unknown = await response.json();
      return typeof snapshot === 'object' && snapshot !== null && 'asOfSeq' in snapshot && typeof snapshot.asOfSeq === 'number'
        ? snapshot.asOfSeq
        : -1;
    }, resumedReceipt.projectId);
    await expect.poll(() => resumedCursors.get(resumedReceipt.projectId)).toBe(resumedSnapshotSeq);
    const resumedHistory = await page.evaluate(async (projectId) =>
      (await fetch(`/api/projects/${projectId}/events/history?limit=100`)).json() as Promise<{
        events: { type: string }[];
      }>,
    resumedReceipt.projectId);
    expect(resumedHistory.events.filter((event) => event.type === 'project_creation_accepted')).toHaveLength(1);
    await expect(page.getByRole('listitem').filter({ hasText: 'Progetto ripreso dopo arresto' })).toHaveCount(1);

    await page.bringToFront();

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
          role: 'solver',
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
          role: 'solver',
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
    }, { endpoint: controlledProvider.endpoint, projectId: receipt.projectId });
    expect(setup).toMatchObject({ credentialStatus: 200, configurationStatus: 201, verificationStatus: 202 });

    await controlledProvider.started;
    await expect(mirrorPage.getByRole('status').filter({ hasText: /Lavoro in corso da/ })).toBeVisible();
    await expect(mirrorPage.getByText('Browser partial response survives reconnect.')).toBeVisible();
    await waitForSavedWorkText(page, receipt.projectId, setup.projectAsOfSeq, 'Browser partial response survives reconnect.');
    await mirrorPage.reload();
    await waitForSavedWorkText(mirrorPage, receipt.projectId, setup.projectAsOfSeq, 'Browser partial response survives reconnect.');
    await expect(mirrorPage.getByText('Browser partial response survives reconnect.')).toBeVisible();

    controlledProvider.release();
    await expect(mirrorPage.getByRole('status').filter({ hasText: 'Risposta interrotta. Ultimo testo salvato e recuperabile.' })).toBeVisible();
    await expect.poll(
      async () => page.evaluate(async (verificationId) => {
        const response = await fetch(`/api/models/verify/${verificationId}`);
        const payload: unknown = await response.json().catch(() => null);
        if (typeof payload === 'object' && payload !== null && 'status' in payload && typeof payload.status === 'string') {
          return payload.status;
        }
        return `http_${response.status}`;
      }, setup.verificationId),
      { timeout: 10_000 },
    ).toMatch(/^(failed|uncertain)$/);
    const interruption = await page.evaluate(async (verificationId) => {
      const response = await fetch(`/api/models/verify/${verificationId}`);
      return await response.json() as { interruptedResponse: { text: string } | null };
    }, setup.verificationId);
    expect(interruption.interruptedResponse).toEqual({
      workId: expect.any(String),
      text: 'Browser partial response survives reconnect.',
      savedAt: expect.any(String),
    });
    const finalProject = await page.evaluate(async (projectId) => {
      const response = await fetch(`/api/projects/${projectId}`);
      return await response.json() as { asOfSeq: number };
    }, receipt.projectId);
    expect(finalProject.asOfSeq).toBe(setup.projectAsOfSeq);
    await controlledProvider.close();
    controlledProvider = undefined;

    await page.unroute('**/api/projects/*/events*');

    await page.bringToFront();
    await page.getByLabel('Argomento').fill('Progetto in conflitto');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Una risposta diversa non va applicata.');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Verificare che esista un solo progetto.');
    await page.route('**/api/projects', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      const input = route.request().postDataJSON() as {
        commandId: string;
        topic: string;
        goal: { expectedKnowledge: string; expectedCapabilities: string };
      };
      await route.continue({ postData: JSON.stringify({ ...input, commandId: receipt.commandId }) });
    });
    const reusedResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/projects') && response.request().method() === 'POST',
    );
    await page.getByTestId('create-project').click();
    const reused = await reusedResponse;
    expect(reused.status()).toBe(409);
    expect(await reused.json()).toMatchObject({ error: 'command_id_reused' });
    await expect(page.getByRole('listitem')).toHaveCount(2);
    await page.unroute('**/api/projects');
    await mirrorPage.close();
    mirror = undefined;
    await page.context().clearCookies();
    await page.goto('/login');
    await expect(page.getByText(/Servizi email assenti/)).toBeVisible();
    await expect(page.getByText(/reimpostarla dalla CLI dell’host/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Password dimenticata' })).toHaveCount(0);
    await page.getByLabel('Email').fill('browser@example.test');
    await page.getByLabel('Password').fill('a-browser-test-password');
    await page.getByTestId('login-submit').click();
    await page.waitForURL('/', { timeout: 10_000 });
    await expect(page.getByRole('link', { name: 'Amministrazione' })).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Preferenze telemetriche' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Account e accessi' })).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForURL('/account');
    await expect(page.getByRole('heading', { name: 'Account e accessi' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Accessi attivi' })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Chrome' }).first()).toContainText('Ultimo utilizzo');
    await expect(page.getByRole('button', { name: 'Revoca tutti gli accessi' })).toBeEnabled();
    await page.goto('/');
    await page.getByRole('link', { name: 'Amministrazione' }).click();
    await page.waitForURL('/admin');
    await expect(page.getByRole('heading', { name: 'Amministrazione dell’istanza' })).toBeVisible();
    await expect(page.getByText('Servizi email: assenti')).toBeVisible();
    await expect(page.getByText(/non i contenuti o i progressi dei learner/)).toBeVisible();
    await page.getByLabel('Email', { exact: true }).fill('learner@example.test');
    await page.getByLabel('Password iniziale (almeno 12 caratteri)').fill('a-learner-test-password');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1995');
    await page.getByLabel(/Account di prova \(fissato alla creazione/).check();
    await page.getByRole('button', { name: 'Crea account' }).click();
    const learnerRow = page.getByRole('listitem').filter({ hasText: 'learner@example.test' });
    await expect(learnerRow).toContainText('email non verificata');
    await expect(learnerRow).toContainText('account di prova');
    await expect(learnerRow).toContainText('account attivo');
    await learnerRow.getByRole('button', { name: 'Disattiva account' }).click();
    await expect(learnerRow).toContainText('account disattivato');
    await expect(page.getByRole('status')).toContainText('nuovi lavori sono sospesi');
    await learnerRow.getByRole('button', { name: 'Riattiva account' }).click();
    await expect(learnerRow).toContainText('account attivo');

    const instanceSecret = 'e2e-instance-key-secret-1001';
    await page.getByLabel('Credenziale').fill(instanceSecret);
    await page.getByRole('button', { name: 'Salva credenziale cifrata' }).click();
    await expect(page.locator('p[aria-live="polite"]')).toContainText('Credenziale d’istanza aggiornata.');
    await expect(page.getByText('ultime cifre: 1001')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(instanceSecret);
    await expect(page.locator('#instance-credential-value')).toHaveValue('');

    await page.goto('/account');
    await page.getByLabel('Token di accesso').fill('e2e-personal-oauth-secret-2002');
    await page.getByLabel('Token di rinnovo (opzionale)').fill('e2e-refresh-secret-3003');
    await page.getByRole('button', { name: 'Collega OAuth' }).click();
    await expect(page.locator('p[aria-live="polite"]')).toContainText('OAuth collegato.');
    await expect(page.getByText(/ultime cifre: 2002/)).toBeVisible();
    await expect(page.locator('body')).not.toContainText('e2e-personal-oauth-secret-2002');
    await expect(page.locator('body')).not.toContainText('e2e-refresh-secret-3003');

    await page.getByLabel('ID della fonte').fill('11111111-1111-4111-8111-111111111111');
    await page.getByLabel('Origine HTTPS autorizzata').fill('https://git.example.test');
    await page.getByLabel('Token Git in sola lettura').fill('e2e-git-secret-4004');
    await page.getByRole('button', { name: 'Collega token Git' }).click();
    await expect(page.locator('p[aria-live="polite"]')).toContainText('Token Git collegato');
    await expect(page.getByText(/ultime cifre: 4004/)).toBeVisible();
    await expect(page.locator('body')).not.toContainText('e2e-git-secret-4004');
    await page.getByRole('button', { name: 'Scollega token Git' }).click();
    await expect(page.locator('p[aria-live="polite"]')).toContainText('Revocalo anche presso il servizio Git');
    await page.getByRole('button', { name: 'Scollega OAuth' }).click();
    await expect(page.locator('p[aria-live="polite"]')).toContainText('Revoca la sessione presso il provider');
    for (const secret of [
      'e2e-instance-key-secret-1001',
      'e2e-personal-oauth-secret-2002',
      'e2e-refresh-secret-3003',
      'e2e-git-secret-4004',
    ]) {
      expect(consoleRecords.join('\n')).not.toContain(secret);
    }
    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: 'Amministrazione dell’istanza' })).toBeVisible();

    const learnerId = await page.evaluate(async () => {
      const accounts = await (await fetch('/api/admin/accounts')).json() as Array<{ accountId: string; email: string }>;
      return accounts.find((account) => account.email === 'learner@example.test')?.accountId ?? null;
    });
    if (!learnerId) throw new Error('The administrator account list did not include the learner.');

    learnerContext = await browser.newContext();
    const learnerPage = await learnerContext.newPage();
    const baseUrl = new URL('/', page.url());
    await learnerPage.goto(new URL('/login', baseUrl).toString());
    await learnerPage.getByLabel('Email').fill('learner@example.test');
    await learnerPage.getByLabel('Password').fill('a-learner-test-password');
    const disabledViewResponse = learnerPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/account/tester-view',
    );
    await learnerPage.getByTestId('login-submit').click();
    await learnerPage.waitForURL(baseUrl.toString());
    await expect(learnerPage.getByRole('heading', { name: 'Prima scelta sulla telemetria' })).toBeVisible();
    await expect(learnerPage.getByText(/resta escluso da Qualità, Contenuti e metriche di prodotto/)).toBeVisible();
    await expect(learnerPage.getByLabel(/Includi il mio account in Qualità/)).toBeDisabled();
    await expect(learnerPage.getByLabel(/Autorizzo l’invio dei contenuti del mio account/)).toBeDisabled();
    await learnerPage.getByTestId('telemetry-choice-submit').click();
    await expect(learnerPage.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    expect((await disabledViewResponse).status()).toBe(403);
    await expect(learnerPage.getByTestId('tester-view-toggle')).toHaveCount(0);

    await learnerPage.getByLabel('Argomento').fill('Progetto account di prova');
    await learnerPage.getByLabel('Cosa ti aspetti di sapere?').fill('Verificare che l’account di prova possa creare un progetto.');
    await learnerPage.getByLabel('Cosa ti aspetti di saper fare?').fill('Usare lo stesso flusso del learner normale.');
    const testProjectResponse = learnerPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/projects' && response.request().method() === 'POST',
    );
    await learnerPage.getByTestId('create-project').click();
    expect((await testProjectResponse).status()).toBe(202);
    const testReceipt = await (await testProjectResponse).json() as { projectId: string };
    await expect(learnerPage.getByRole('status')).toContainText('Progetto creato: Progetto account di prova.');

    await learnerRow.getByRole('button', { name: 'Abilita vista tester per learner@example.test' }).click();
    await expect(page.getByRole('status')).toContainText('Vista tester abilitata per il titolare');
    const enabledViewResponse = learnerPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/account/tester-view',
    );
    await learnerPage.reload();
    expect((await enabledViewResponse).status()).toBe(200);
    const adminRead = await page.evaluate(async (accountId) =>
      (await fetch(`/api/account/tester-view?accountId=${accountId}`)).status,
    learnerId);
    expect(adminRead).toBe(403);

    const toggle = learnerPage.getByTestId('tester-view-toggle');
    await expect(toggle).toHaveText('Accendi vista tester');
    await toggle.click();
    const panel = learnerPage.getByTestId('tester-view-panel');
    await expect(panel.getByRole('status')).toHaveText('Vista tester accesa.');
    await expect(panel).toContainText('projects');
    await expect(panel).toContainText('/');
    await expect(panel).toContainText(learnerId);
    await expect(panel).toContainText(testReceipt.projectId);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    const activeAdminRead = await page.evaluate(async (accountId) =>
      (await fetch(`/api/account/tester-view?accountId=${accountId}`)).status,
    learnerId);
    expect(activeAdminRead).toBe(403);

    const createProjectResponse = learnerPage.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/projects' && response.request().method() === 'POST',
    );
    await learnerPage.getByLabel('Argomento').fill('Tester panel project');
    await learnerPage.getByLabel('Cosa ti aspetti di sapere?').fill('How the tester panel remains owner-only.');
    await learnerPage.getByLabel('Cosa ti aspetti di saper fare?').fill('Read the active owner-only view.');
    await learnerPage.getByTestId('create-project').click();
    const testerReceipt = await (await createProjectResponse).json() as { projectId: string };
    await expect(panel).toContainText(testerReceipt.projectId);

    await toggle.click();
    await expect(panel.getByRole('status')).toHaveText('Vista tester spenta.');
    await expect(panel).not.toContainText(learnerId);
    await expect(panel).not.toContainText(testReceipt.projectId);
    await expect(panel).not.toContainText(testerReceipt.projectId);
  } finally {
    await learnerContext?.close();
    await controlledProvider?.close();
    releaseProjectEvents();
    await mirror?.close();
    const browserState = await page.evaluate(() => {
      const form = document.querySelector('form');
      const codeInput = document.querySelector<HTMLInputElement>('input[name="code"]');
      const passwordInput = document.querySelector<HTMLInputElement>('input[name="password"]');
      const url = new URL(location.href);
      return {
        path: url.pathname,
        queryKeys: [...url.searchParams.keys()],
        codeFilled: Boolean(codeInput?.value),
        passwordFilled: Boolean(passwordInput?.value),
        reactFormKeys: Object.keys(form ?? {}).filter((key) => key.startsWith('__react')),
      };
    }).catch(() => ({ path: 'unavailable', queryKeys: [], codeFilled: false, passwordFilled: false, reactFormKeys: [] }));
    console.log(`BROWSER_STATE ${JSON.stringify(browserState)}`);
    console.log(`BROWSER_CONSOLE_DIAGNOSTICS\n${consoleRecords.join('\n')}`);
    console.log(`BROWSER_NETWORK_DIAGNOSTICS\n${networkRecords.join('\n')}`);
    await testInfo.attach('console.jsonl', {
      body: consoleRecords.join('\n'),
      contentType: 'application/x-ndjson',
    });
    await testInfo.attach('network.jsonl', {
      body: networkRecords.join('\n'),
      contentType: 'application/x-ndjson',
    });
  }
});
