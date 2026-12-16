import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openProject, openTab } from '../../packages/testing/src/browser';

const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('the learner reads Esperienza, Reviewer, Affidabilità and the waits of a project: signals and cases in words, never a penalty, a failure without a verdict never an error of theirs', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {} as { itemId?: string; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Parliamo delle join.' }, response: { kind: 'free_text' } }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.itemId!) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'i11', object: 'chat.completion.chunk', created: 1, model: 'i11', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: 'i11', object: 'chat.completion.chunk', created: 1, model: 'i11', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('i11-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-i11-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const configured = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses: number[] = [];
      for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor']) {
        const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
        statuses.push(result.status);
      }
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(configured).toEqual([201, 201, 201, 201]);
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });

    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL dashboard', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => { const preparations = (await client.getProject(projectId)).exercisePreparations ?? []; return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending'); }, { timeout: 60_000 }).toBe(true);
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1 });

    // The server fact first: the Tutor turn ended and is a wait of the dashboard.
    const dashboardUrl = `${new URL(page.url()).origin}/api/account/dashboard?projectId=${projectId}`;
    type Latency = { phase: string; median: number | null; p95: number | null; sampleSize: number };
    const read = async () => await (await fetch(dashboardUrl, { headers: { cookie } })).json() as { performance: { latencies: Latency[] } };
    await expect.poll(async () => (await read()).performance.latencies.find(({ phase }) => phase === 'tutor_turn_end')?.sampleSize ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
    const turnEnd = (await read()).performance.latencies.find(({ phase }) => phase === 'tutor_turn_end')!;

    await page.reload();
    await openProject(page, 'SQL dashboard', 'Progressi');
    await openTab(page, 'Esperienza e affidabilità');
    const panel = page.getByTestId(`personal-dashboard-${projectId}`);
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('dashboard-experience')).toContainText('Risposte del Tutor che hai fermato: 0.');
    await expect(panel).toContainText('Segnali per migliorare lo studio: non tolgono nulla a te né ai tuoi progressi.');
    await expect(page.getByTestId('dashboard-unresolved')).toContainText('Nessuna valutazione in errore.');
    await expect(page.getByTestId('dashboard-latency-tutor_turn_end')).toContainText(`su ${turnEnd.sampleSize} ${turnEnd.sampleSize === 1 ? 'osservazione' : 'osservazioni'}`);
    await expect(page.getByTestId('dashboard-latency-evaluation_wait')).toContainText('nessuna osservazione, non valutabile.');
    await expect(panel).not.toContainText(/penalit|malus|punteggio|\belo\b|rating/i);

    // Every case in words on one page: the same read with a fixture (the server is where the real figures come from; this checks what is said of each case).
    const fixture = {
      projects: [{ projectId, topic: 'SQL dashboard', archived: false }], realSample: true,
      // The caps reached are said in words: the evaluation wait on its latest 1000 observations, partial costs, a list with older cases left out.
      limits: {
        listEntries: 100, samplesPerPhase: 1000, callsPerProject: 1000,
        reached: {
          unresolvedErrors: false, suspendedContents: true, artifacts: false, codeReferences: false, calls: true,
          phases: { tutor_first_token: false, tutor_turn_end: false, evaluation_wait: true, roadmap_generation: false, pool_generation: false, queue_wait: false },
        },
      },
      experience: { perceivedDifficulty: { easy: 1, effortful: 2, very_hard: 1, skipped: 1, sampleSize: 4 }, interruptions: 1, continueRequests: 2, feedback: { rephrase: 3, reports: 1 } },
      reviewer: { outcomes: { pass: 1, partial: 0, fail: 1 }, contested: 1, reviewerErrors: 1, technicalFailures: 2 },
      reliability: {
        unresolvedErrors: [{ projectId, exerciseId: 'esercizio-a', kind: 'reviewer_error', node: 'Join', nodeId: 'joins' }, { projectId, exerciseId: 'esercizio-b', kind: 'technical', node: null, nodeId: null }, { projectId, exerciseId: 'esercizio-e', kind: 'invalid_item', node: 'Join', nodeId: 'joins' }],
        suspendedContents: [{ projectId, itemId: 'item-c', reason: 'contested', retiredAt: '2026-10-01T10:00:00.000Z', replacement: 'failed', node: 'Join' }],
        artifacts: [{ projectId, artifactId: 'artefatto-d', type: 'diagram', validity: 'reported', summary: 'Il flusso fra primario e replica', node: 'Join', nodeId: 'joins' }, { projectId, artifactId: 'blocco-f', type: 'steps', validity: 'broken', summary: null, node: 'Join', nodeId: 'joins' }],
        codeReferences: [{ projectId, reference: 'src/join.ts:1-9', validity: 'changed' }],
      },
      performance: {
        latencies: [{ phase: 'evaluation_wait', median: 1500, p95: 4000, sampleSize: 1000 }, { phase: 'tutor_turn_end', median: 2000, p95: 3000, sampleSize: 3 }],
        // The full totals the route returns (`summariseCalls`): five calls of unknown cost, no tokens reported, no role breakdown needed here.
        costs: {
          calls: 5, byProvenance: { provider_reported: 0, catalog_estimate: 0, subscription_equivalent: 0, not_executed: 0, unavailable: 0, unknown: 5 },
          knownTotalUsd: null, subscriptionEquivalentUsd: null, callsWithoutKnownCost: 5,
          tokens: { callsReporting: 0, input: null, output: null, cacheRead: null, cacheWrite: null }, roles: [],
        },
      },
    };
    await page.route(dashboardUrl, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixture) }));
    await page.reload();
    await expect(page.getByTestId('dashboard-experience')).toContainText('Difficoltà percepita su 4 risposte: facile 1, impegnativo 2, molto difficile 1. Non indicata per scelta: 1 (le risposte «Non lo so» non la chiedono).');
    await expect(page.getByTestId('dashboard-experience')).toContainText('Richieste di passare al nodo successivo: 2.');
    await expect(page.getByTestId('dashboard-reviewer')).toContainText('Errori del Reviewer (risposta del modello non usabile): 1. Guasti tecnici senza voto: 2. Né gli uni né gli altri contano come risposte errate.');
    await expect(page.getByTestId('dashboard-reviewer')).toContainText('Esiti delle risposte valutate dal Reviewer: corrette 1, in parte 0, errate 1. Le risposte chiuse e i «Non lo so» non sono qui.');
    const unresolved = page.getByTestId('dashboard-unresolved');
    await expect(unresolved).toContainText('Esercizio sul nodo «Join»: errore del Reviewer. Puoi riprovare la valutazione dall’esercizio: vai al nodo.');
    await expect(unresolved).toContainText('Esercizio su un nodo non più nella roadmap: guasto tecnico, senza voto.');
    await expect(unresolved).toContainText('Esercizio sul nodo «Join»: esercizio non correggibile automaticamente (problema del contenuto, non tuo).');
    // «vai al nodo» opens that node of the roadmap by its id, not the free field of the node id.
    await expect(unresolved.getByRole('link', { name: 'vai al nodo' })).toHaveCount(1);
    await expect(unresolved.getByRole('link', { name: 'vai al nodo' })).toHaveAttribute('href', `#nodo/${projectId}/joins`);
    await expect(page.getByTestId('dashboard-suspended')).toContainText('Esercizio sul nodo «Join»: contestato, sostituto non riuscito.');
    await expect(page.getByTestId('dashboard-suspended')).toContainText('Sono mostrati i 100 casi più recenti: i precedenti non sono in questo elenco.');
    await expect(unresolved).not.toContainText('casi più recenti');
    await expect(page.getByTestId('dashboard-artifacts')).toContainText('Diagramma «Il flusso fra primario e replica» sul nodo «Join»: segnalato da te.');
    await expect(page.getByTestId('dashboard-artifacts')).toContainText('Passi del Tutor sul nodo «Join»: non mostrabile.');
    await expect(page.getByTestId('dashboard-code-references')).toContainText('src/join.ts:1-9: righe cambiate.');
    await expect(page.getByTestId('dashboard-latency-evaluation_wait')).toContainText('mediana 1,5 s, p95 4 s, sulle ultime 1000 osservazioni.');
    await expect(page.getByTestId('dashboard-latency-tutor_turn_end')).toContainText('mediana 2 s, p95 3 s, su 3 osservazioni.');
    await expect(page.getByTestId('dashboard-costs')).toContainText('Totale noto: nessun importo noto.');
    await expect(page.getByTestId('dashboard-costs')).toContainText('Costi parziali: contano solo le ultime 1000 chiamate di ogni progetto; il totale completo è nei costi del progetto.');
    await unresolved.getByRole('link', { name: 'vai al nodo' }).click();
    const detail = page.getByRole('region', { name: /^Dettaglio del nodo / });
    await expect(detail.getByRole('heading', { name: 'Join' })).toBeVisible();
    await expect(detail).toContainText('Join');
    await expect(detail).toContainText('Riconoscere le join');
    // An archived project is read only: no invitation to retry.
    await page.route(dashboardUrl, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...fixture, projects: [{ projectId, topic: 'SQL dashboard', archived: true }] }) }));
    await page.reload();
    // The reload keeps the node's detail open (it has its address); Back returns to the project page.
    await expect(detail.getByRole('heading', { name: 'Join' })).toBeVisible();
    await page.goBack();
    // «vai al nodo» moved the view to «Roadmap» (#project-<id>): the dashboard is back in «Progressi».
    await openTab(page, 'Progressi');
    await openTab(page, 'Esperienza e affidabilità');
    await expect(page.getByTestId(`personal-dashboard-${projectId}`)).toContainText('Progetto archiviato: in sola lettura, nulla si può riprovare.');
    await expect(page.getByTestId('dashboard-unresolved')).not.toContainText('Puoi riprovare');
    await page.unroute(dashboardUrl);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});
