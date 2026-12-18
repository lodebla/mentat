import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { Cookie, Page, Route } from '@playwright/test';
import { expect, test as base } from './support/audited-test';
import { busyAnswer, resumeAsStartedBeforeT24 } from './support/pre-t24-verification';
import { openTab, tabTo } from '../../packages/testing/src/browser';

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

let controlledProvider: ControlledProvider;
let adminCookies: Cookie[];
let modelConfigId: string;

const test = base.extend({
  page: async ({ page }, use, testInfo) => {
  const consoleRecords: string[] = [];
  const networkRecords: string[] = [];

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
    await page.context().addCookies(adminCookies);
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Amministrazione' })).toBeVisible();
    await use(page);
  } finally {
    for (const secret of [
      'e2e-instance-key-secret-1001',
      'e2e-git-secret-4004',
    ]) {
      expect(consoleRecords.join('\n')).not.toContain(secret);
    }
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
  },
});

test.beforeAll(async ({ browser, baseURL }) => {
  controlledProvider = await startInterruptedProvider();
  const page = await browser.newPage({ baseURL: baseURL! });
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
    adminCookies = await page.context().cookies();
    modelConfigId = await configureProvider(page);
  } finally {
    await page.close();
  }
});

test.afterAll(async () => {
  await controlledProvider?.close();
});

async function configureProvider(page: Page) {
    const setup = await page.evaluate(async (endpoint) => {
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
      return { credentialStatus: credentialResponse.status, configurationStatus: configurationResponse.status, modelConfigId: configuration.modelConfigId };
    }, controlledProvider.endpoint);
    expect(setup).toMatchObject({ credentialStatus: 200, configurationStatus: 201 });
    return setup.modelConfigId;
}

async function createProject(page: Page) {
    await page.getByTestId('nav-new-project').click();
    const projectEventsGate = Promise.withResolvers<void>();
    const projectEventsContinued = Promise.withResolvers<void>();

    // FINAL punto 1: the events of the projects arrive on the one stream of the tab, `/api/events?project=<id>:<cursor>…`.
    await page.route('**/api/events?**', async (route) => {
      await projectEventsGate.promise;
      await route.continue();
      projectEventsContinued.resolve();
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
    await expect(page.getByRole('status').filter({ hasText: 'Comando accettato. Creazione del progetto in corso.' })).toContainText('Comando accettato. Creazione del progetto in corso.');
    // Until its events arrive the project is neither shown nor listed in the sidebar.
    await expect(page.getByTestId(`project-workspace-${receipt.projectId}`)).toHaveCount(0);
    await expect(page.getByTestId(`nav-project-${receipt.projectId}`)).toHaveCount(0);

    projectEventsGate.resolve();
    await projectEventsContinued.promise;
    await page.unroute('**/api/events?**');
    await expect(page.getByRole('status').filter({ hasText: 'Progetto creato: Progetto Playwright.' })).toContainText('Progetto creato: Progetto Playwright.');
    // The checks read the workspace of this project: its header (status) and the initial conversation (goals).
    const workspace = page.getByTestId(`project-workspace-${receipt.projectId}`);
    await expect(workspace).toContainText('In preparazione');
    await expect(workspace).toContainText('Come un log replicato resta coerente.');
    await expect(workspace).toContainText('Diagnosticare uno split brain.');
    return receipt;
}

test('a project appears only after its events arrive and a reused command creates no duplicate', async ({ page }) => {
    const receipt = await createProject(page);
    await page.bringToFront();
    // A second project starts from «Nuovo progetto»: the composer is on «Oggi», not on a project's page.
    await page.getByTestId('nav-new-project').click();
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
    // «Oggi» and the sidebar list every project of the account: still one.
    await expect(page.locator('[data-testid^="home-project-"]')).toHaveCount(1);
    await expect(page.getByRole('navigation', { name: 'Navigazione principale' }).locator('a[href^="/#project-"]')).toHaveCount(1);
    await page.unroute('**/api/projects');
});

test('a repository redirect requires explicit approval before import', async ({ page }) => {
    const receipt = await createProject(page);
    const movedRepositoryUrl = 'https://new-host.example.test/group/repository.git';
    const importCommands: Array<{ commandId: string; url: string; reference?: string }> = [];
    await page.route(`**/api/projects/${receipt.projectId}`, async (route) => {
      const responseSnapshot = await route.fetch();
      const snapshot = await responseSnapshot.json() as Record<string, unknown>;
      await route.fulfill({
        response: responseSnapshot,
        body: JSON.stringify({
          ...snapshot,
          repositoryImport: {
            status: 'redirect_required',
            url: 'https://old-host.example.test/group/repository.git',
            reference: null,
            availableReferences: [],
            redirectUrl: movedRepositoryUrl,
            errorCode: 'redirect_required',
            message: 'Choose the new repository URL.',
          },
        }),
      });
    });
    await page.route(`**/api/projects/${receipt.projectId}/commands/import_repository`, async (route) => {
      const input = route.request().postDataJSON() as { commandId: string; url: string; reference?: string };
      importCommands.push(input);
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'accepted',
          commandId: input.commandId,
          workId: '11111111-1111-4111-8111-111111111111',
          projectId: receipt.projectId,
          refs: { projectId: receipt.projectId, repositoryImportId: '22222222-2222-4222-8222-222222222222' },
          seq: receipt.seq + 2,
          acceptedAt: '2026-01-02T03:04:05.000Z',
        }),
      });
    });
    await page.reload();
    await openTab(page, 'Repository');
    const repositoryPanel = page.getByRole('region', { name: 'Repository Git per Progetto Playwright' });
    await expect(repositoryPanel).toContainText('Usa il nuovo indirizzo');
    await page.getByRole('button', { name: 'Usa il nuovo indirizzo' }).click();
    await expect(page.getByLabel('URL HTTPS del repository')).toHaveValue(movedRepositoryUrl);
    expect(importCommands).toHaveLength(0);
    await repositoryPanel.getByRole('button', { name: 'Importa repository' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Importazione accettata.' })).toContainText('Importazione accettata.');
    expect(importCommands).toHaveLength(1);
    expect(importCommands[0]?.url).toBe(movedRepositoryUrl);
    await page.unroute(`**/api/projects/${receipt.projectId}`);
    await page.unroute(`**/api/projects/${receipt.projectId}/commands/import_repository`);
});

test('two tabs racing to change nodes agree on a single active chat', async ({ page }) => {
    const mirrorPage = await page.context().newPage();
    await mirrorPage.goto('/');
    await expect(mirrorPage.getByRole('link', { name: 'Amministrazione' })).toBeVisible();
    const receipt = await createProject(page);
    await mirrorPage.bringToFront();
    await mirrorPage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    // The second tab is on «Oggi», where the new project is a row of «I tuoi progetti»: it opens from there.
    await mirrorPage.getByTestId(`home-project-${receipt.projectId}`).click();
    const mirrorWorkspace = mirrorPage.getByTestId(`project-workspace-${receipt.projectId}`);
    await expect(mirrorWorkspace).toContainText('In preparazione');
    await expect(mirrorWorkspace).toContainText('Come un log replicato resta coerente.');
    await expect(mirrorWorkspace).toContainText('Diagnosticare uno split brain.');
    await openTab(mirrorPage, 'Sessioni');
    await openTab(page, 'Sessioni');

    const focusVersionTestId = `activation-version-${receipt.projectId}`;
    const activeFocusTestId = `active-session-${receipt.projectId}`;
    await page.getByLabel('ID del nodo per Progetto Playwright').fill('node-base');
    await page.getByTestId(`activate-node-${receipt.projectId}`).click();
    await expect(page.getByTestId(focusVersionTestId)).toHaveText('1');
    await expect(page.getByTestId(activeFocusTestId)).toContainText('node-base');
    await expect(mirrorPage.getByTestId(focusVersionTestId)).toHaveText('1');
    await expect(mirrorPage.getByTestId(activeFocusTestId)).toContainText('node-base');

    let activationRequests = 0;
    const activationBarrier = Promise.withResolvers<void>();
    const holdActivation = async (route: Route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      activationRequests += 1;
      if (activationRequests === 2) activationBarrier.resolve();
      await activationBarrier.promise;
      await route.continue();
    };
    await page.route('**/api/projects/*/commands/activate_session', holdActivation);
    await mirrorPage.route('**/api/projects/*/commands/activate_session', holdActivation);
    const pageActivationResponse = page.waitForResponse((response) =>
      response.url().endsWith('/commands/activate_session') && response.request().method() === 'POST',
    );
    const mirrorActivationResponse = mirrorPage.waitForResponse((response) =>
      response.url().endsWith('/commands/activate_session') && response.request().method() === 'POST',
    );
    await page.getByLabel('ID del nodo per Progetto Playwright').fill('node-b');
    await mirrorPage.getByLabel('ID del nodo per Progetto Playwright').fill('node-c');
    await Promise.all([
      page.getByTestId(`activate-node-${receipt.projectId}`).click(),
      mirrorPage.getByTestId(`activate-node-${receipt.projectId}`).click(),
    ]);
    const [pageResponse, mirrorResponse] = await Promise.all([pageActivationResponse, mirrorActivationResponse]);
    await page.unroute('**/api/projects/*/commands/activate_session');
    await mirrorPage.unroute('**/api/projects/*/commands/activate_session');
    expect([pageResponse.status(), mirrorResponse.status()].sort()).toEqual([200, 409]);
    const winnerNode = pageResponse.status() === 200 ? 'node-b' : 'node-c';
    const losingPage = pageResponse.status() === 409 ? page : mirrorPage;
    await expect(losingPage.getByRole('status').filter({ hasText: 'Questa scheda non era aggiornata.' })).toContainText('Questa scheda non era aggiornata.');
    await expect(page.getByTestId(focusVersionTestId)).toHaveText('2');
    await expect(mirrorPage.getByTestId(focusVersionTestId)).toHaveText('2');
    await expect(page.getByTestId(activeFocusTestId)).toContainText(winnerNode);
    await expect(mirrorPage.getByTestId(activeFocusTestId)).toContainText(winnerNode);
    // ONECHAT: the winning change moves the one chat; no chat is suspended, and both tabs list the nodes it touched.
    await expect(page.locator('[data-testid^="session-readonly-"]')).toHaveCount(0);
    for (const tab of [page, mirrorPage]) {
      await expect(tab.getByTestId(/^session-nodes-/)).toContainText('node-base');
      await expect(tab.getByTestId(/^session-nodes-/)).toContainText(winnerNode);
    }
});

test('an interrupted verification survives stream resync and reload without changing the project', async ({ page }) => {
    const receipt = await createProject(page);
    const mirrorPage = await page.context().newPage();
    await mirrorPage.goto(page.url());
    await expect(mirrorPage.getByTestId(`project-workspace-${receipt.projectId}`)).toBeVisible();

    let forcedResync = false;
    const streamCursors: string[] = [];
    // The cursor of this project travels as `project=<id>:<cursor>` on the one stream of the tab (FINAL punto 1).
    await mirrorPage.route('**/api/events?**', async (route) => {
      const url = new URL(route.request().url());
      const followed = url.searchParams.getAll('project');
      const cursorOf = (entries: string[]) => entries.find((entry) => entry.startsWith(`${receipt.projectId}:`))?.slice(receipt.projectId.length + 1);
      if (!forcedResync && cursorOf(followed) !== undefined) {
        forcedResync = true;
        url.searchParams.delete('project');
        for (const entry of followed) url.searchParams.append('project', entry.startsWith(`${receipt.projectId}:`) ? `${receipt.projectId}:999` : entry);
      }
      const cursor = cursorOf(url.searchParams.getAll('project'));
      if (cursor !== undefined) streamCursors.push(cursor);
      await route.continue({ url: url.toString() });
    });

    // The performance proposal accepted at creation fails in the background (no generator configured): its fact lands about two seconds
    // after creation, whatever the test does meanwhile. Settled first, so that the snapshot read below is the latest fact when the stream reconnects.
    await expect.poll(() => page.evaluate(async (projectId) => ((await (await fetch(`/api/projects/${projectId}/events/history?limit=20`)).json()) as { events: { type: string }[] })
      .events.some((event) => event.type === 'performance_proposal_failed'), receipt.projectId), { timeout: 30_000 }).toBe(true);
    const setup = await page.evaluate(async ({ modelConfigId, projectId }) => {
      const projectResponse = await fetch(`/api/projects/${projectId}`);
      const project = await projectResponse.json() as { asOfSeq: number };
      const verificationResponse = await fetch('/api/models/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          role: 'exercise_generator',
          modelConfigId,
          approved: true,
          projectId,
        }),
      });
      const verification = await verificationResponse.json() as { verificationId: string };
      return {
        verificationStatus: verificationResponse.status,
        verificationId: verification.verificationId,
        projectAsOfSeq: project.asOfSeq,
      };
    }, { modelConfigId, projectId: receipt.projectId });
    expect(setup.verificationStatus).toBe(202);
    await resumeAsStartedBeforeT24(setup.verificationId);

    await controlledProvider.started;
    await expect(mirrorPage.getByRole('status').filter({ hasText: /Lavoro in corso da/ })).toBeVisible();
    await expect(mirrorPage.getByText('Browser partial response survives reconnect.')).toBeVisible();
    await mirrorPage.reload();
    await expect(mirrorPage.getByText('Browser partial response survives reconnect.')).toBeVisible();
    await expect.poll(() => streamCursors.length).toBeGreaterThan(1);
    expect(streamCursors[0]).toBe('999');
    expect(streamCursors).toContain(String(setup.projectAsOfSeq));

    controlledProvider.release();
    await expect(mirrorPage.getByRole('status').filter({ hasText: 'Risposta interrotta. Ultimo testo salvato e recuperabile.' })).toBeVisible();
    await expect.poll(async () => page.evaluate(async (verificationId) => {
      const response = await fetch(`/api/models/verify/${verificationId}`);
      return (await response.json() as { status: string }).status;
    }, setup.verificationId)).toMatch(/^(failed|uncertain)$/);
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

    await mirrorPage.unroute('**/api/events?**');
});

test('the first login after revocation reaches the account page by keyboard', async ({ page }) => {
    await page.goto('/account');
    await page.getByRole('listitem').filter({ hasText: 'Questo accesso' }).getByRole('button', { name: 'Revoca questo accesso' }).click();
    await page.waitForURL('/login');
    await expect(page.getByText(/Servizi email assenti/)).toBeVisible();
    await expect(page.getByText(/reimpostarla dalla CLI dell’host/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Password dimenticata' })).toHaveCount(0);
    await page.getByLabel('Email').fill('browser@example.test');
    await page.getByLabel('Password').fill('a-browser-test-password');
    const login = page.waitForResponse((response) => response.url().endsWith('/api/auth/login') && response.request().method() === 'POST');
    await page.getByTestId('login-submit').click();
    expect((await login).ok()).toBe(true);
    await page.waitForURL('/');
    adminCookies = await page.context().cookies();
    await expect(page.getByRole('link', { name: 'Amministrazione' })).toBeVisible();
    // The links live in the sidebar: reached by keyboard, whatever precedes them in the shell.
    await tabTo(page, 'telemetry-link');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Account e accessi' })).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForURL('/account');
    await expect(page.getByRole('heading', { name: 'Account e accessi' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Accessi attivi' })).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Chrome' }).first()).toContainText('Ultimo utilizzo');
    await expect(page.getByRole('button', { name: 'Revoca tutti gli accessi' })).toBeEnabled();
});

async function createAccount(page: Page, email: string) {
    await page.getByRole('link', { name: 'Amministrazione' }).click();
    await page.waitForURL('/admin');
    await expect(page.getByRole('heading', { name: 'Amministrazione dell’istanza' })).toBeVisible();
    await expect(page.getByText('Servizi email: assenti')).toBeVisible();
    await expect(page.getByText(/non i contenuti o i progressi dei learner/)).toBeVisible();
    await page.getByRole('tab', { name: 'Account' }).click();
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByLabel('Password iniziale (almeno 12 caratteri)').fill('a-learner-test-password');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1995');
    await page.getByLabel(/Account di prova \(fissato alla creazione/).check();
    await page.getByRole('button', { name: 'Crea account' }).click();
    const learnerRow = page.getByRole('listitem').filter({ hasText: email });
    await expect(learnerRow).toContainText('email non verificata');
    await expect(learnerRow).toContainText('account di prova');
    await expect(learnerRow).toContainText('account attivo');
    return learnerRow;
}

test('an administrator can suspend and reactivate a test account', async ({ page }) => {
    const learnerRow = await createAccount(page, 'suspended@example.test');
    await learnerRow.getByRole('button', { name: 'Disattiva account' }).click();
    await expect(learnerRow).toContainText('account disattivato');
    await expect(page.getByRole('status').filter({ hasText: 'nuovi lavori sono sospesi' }))
      .toContainText('nuovi lavori sono sospesi');
    await learnerRow.getByRole('button', { name: 'Riattiva account' }).click();
    await expect(learnerRow).toContainText('account attivo');
});

test('instance credentials stay hidden and provider disclosure applies to all roles', async ({ page }) => {
    await page.goto('/admin');

    await page.getByRole('tab', { name: 'Credenziali' }).click();
    const instanceSecret = 'e2e-instance-key-secret-1001';
    await page.getByLabel('Credenziale').fill(instanceSecret);
    await page.getByRole('button', { name: 'Salva credenziale cifrata' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Credenziale d’istanza aggiornata.' }))
      .toContainText('Credenziale d’istanza aggiornata.');
    await expect(page.getByRole('listitem').filter({ hasText: 'ultime cifre: 1001' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText(instanceSecret);
    await expect(page.locator('#instance-credential-value')).toHaveValue('');

    // The administrator confirms the providers' information once, for all the roles, where the models are chosen.
    await page.getByRole('tab', { name: 'Modelli' }).click();
    const information = page.getByTestId('provider-disclosure');
    await expect(information).toContainText('Da confermare.');
    await information.getByRole('button', { name: 'Confermo per tutti i ruoli' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Informativa confermata per tutti i ruoli.' })).toBeVisible();
    await expect(information).toContainText('Confermata per tutti i ruoli.');

    await page.goto('/account');
    await page.getByRole('tab', { name: 'Modelli e provider' }).click();
    await expect(page.getByRole('heading', { name: 'Informazioni sui dati condivisi con i provider' })).toBeVisible();
    await expect(page.getByText('Categorie previste: obiettivi di apprendimento, esercizi e contesto richiesto.')).toBeVisible();
    await expect(page.getByText(/non dichiarate o non note per questo endpoint personalizzato/)).toBeVisible();

});

test('cancelling and restarting ChatGPT authorization keeps the host identity', async ({ page }) => {
    await page.goto('/account');
    await page.getByRole('tab', { name: 'Modelli e provider' }).click();
    await page.getByRole('button', { name: 'Collega ChatGPT' }).click();
    const authorizationLink = page.getByRole('link', { name: 'Apri ChatGPT per autorizzare' });
    await expect(authorizationLink).toHaveAttribute('href', /^https:\/\/auth\.openai\.com\//);
    const authorizationUrl = new URL(await authorizationLink.getAttribute('href') ?? '');
    const agentHostId = authorizationUrl.searchParams.get('ext_agent_host_id');
    expect(agentHostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/i);
    await expect(page.getByText('Accesso ChatGPT in attesa di autorizzazione.', { exact: true })).toBeVisible();
    await expect(page.getByLabel('URL di reindirizzamento ChatGPT')).toBeVisible();
    await page.getByRole('button', { name: 'Annulla connessione' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Connessione ChatGPT annullata.' }))
      .toContainText('Connessione ChatGPT annullata.');

    await page.getByRole('button', { name: 'Collega ChatGPT' }).click();
    const repeatedAuthorizationLink = page.getByRole('link', { name: 'Apri ChatGPT per autorizzare' });
    await expect(repeatedAuthorizationLink).toBeVisible();
    const repeatedAuthorizationUrl = new URL(await repeatedAuthorizationLink.getAttribute('href') ?? '');
    expect(repeatedAuthorizationUrl.searchParams.get('ext_agent_host_id')).toBe(agentHostId);
    await page.getByRole('button', { name: 'Annulla connessione' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Connessione ChatGPT annullata.' }))
      .toContainText('Connessione ChatGPT annullata.');
});

test('a read-only Git token can be attached and removed without displaying its value', async ({ page }) => {
    const receipt = await createProject(page);
    await page.goto('/account');

    await page.getByRole('tab', { name: 'Token Git' }).click();
    await page.getByLabel('ID della fonte').fill(receipt.projectId);
    await page.getByLabel('Origine HTTPS autorizzata').fill('https://git.example.test');
    await page.getByLabel('Token Git in sola lettura').fill('e2e-git-secret-4004');
    await page.getByRole('button', { name: 'Collega token Git' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Token Git collegato' }))
      .toContainText('Token Git collegato');
    await expect(page.getByRole('listitem').filter({ hasText: 'ultime cifre: 4004' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('e2e-git-secret-4004');
    await page.getByRole('button', { name: 'Scollega token Git' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Revocalo anche presso il servizio Git' }))
      .toContainText('Revocalo anche presso il servizio Git');

});

test('only the enabled owner sees the tester panel across two projects', async ({ page, browser }) => {
    const learnerRow = await createAccount(page, 'learner@example.test');

    const learnerId = await page.evaluate(async () => {
      const accounts = await (await fetch('/api/admin/accounts')).json() as Array<{ accountId: string; email: string }>;
      return accounts.find((account) => account.email === 'learner@example.test')?.accountId ?? null;
    });
    if (!learnerId) throw new Error('The administrator account list did not include the learner.');

    const learnerContext = await browser.newContext();
  try {
    const learnerPage = await learnerContext.newPage();
    const baseUrl = new URL('/', page.url());
    await learnerPage.goto(new URL('/login', baseUrl).toString());
    await learnerPage.getByLabel('Email').fill('learner@example.test');
    await learnerPage.getByLabel('Password').fill('a-learner-test-password');
    await learnerPage.getByTestId('login-submit').click();
    await learnerPage.waitForURL(baseUrl.toString());
    await expect(learnerPage.getByRole('heading', { name: 'Prima scelta sulla telemetria' })).toBeVisible();
    await expect(learnerPage.getByText(/resta escluso da Qualità, Contenuti e metriche di prodotto/)).toBeVisible();
    await expect(learnerPage.getByLabel(/Includi il mio account in Qualità/)).toBeDisabled();
    await expect(learnerPage.getByLabel(/Autorizzo l’invio dei contenuti del mio account/)).toBeDisabled();
    await learnerPage.getByTestId('telemetry-choice-submit').click();
    await expect(learnerPage.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    // The page asks for the tester view only when the administrator enabled it; the route still refuses a direct read.
    expect(await learnerPage.evaluate(async () => (await fetch('/api/account/tester-view')).status)).toBe(403);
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
    await expect(learnerPage.getByRole('status').filter({ hasText: 'Progetto creato: Progetto account di prova.' })).toContainText('Progetto creato: Progetto account di prova.');

    await learnerRow.getByRole('button', { name: 'Abilita vista tester per learner@example.test' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Vista tester abilitata per il titolare' }))
      .toContainText('Vista tester abilitata per il titolare');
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
    // I23 added a second live region to the panel (the outcome of the test clock); this one announces the view itself.
    await expect(panel.getByRole('status').filter({ hasText: 'Vista tester' })).toHaveText('Vista tester accesa.');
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
    await learnerPage.getByTestId('nav-new-project').click();
    await learnerPage.getByLabel('Argomento').fill('Tester panel project');
    await learnerPage.getByLabel('Cosa ti aspetti di sapere?').fill('How the tester panel remains owner-only.');
    await learnerPage.getByLabel('Cosa ti aspetti di saper fare?').fill('Read the active owner-only view.');
    await learnerPage.getByTestId('create-project').click();
    const testerReceipt = await (await createProjectResponse).json() as { projectId: string };
    await expect(panel).toContainText(testerReceipt.projectId);

    await toggle.click();
    await expect(panel.getByRole('status').filter({ hasText: /^Vista tester/ })).toHaveText('Vista tester spenta.');
    await expect(panel).not.toContainText(learnerId);
    await expect(panel).not.toContainText(testReceipt.projectId);
    await expect(panel).not.toContainText(testerReceipt.projectId);
  } finally {
    await learnerContext.close();
  }
});
