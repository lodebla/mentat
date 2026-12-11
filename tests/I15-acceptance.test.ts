// I15: acceptance via API pubbliche e CLI operatore con Postgres e worker reali e provider controllato.
// Nessuna dashboard di etichettatura né API HTTP del gold set: il processo controllato passa dalla CLI dell'operatore.
// API in prova:
// - `mentat reference-cases candidates` → JSON `Candidate[]` con
//   { caseId, source: 'prepared' | 'contestation' | 'sample', status: 'awaiting_human_review' | 'labeled' | 'validated',
//     expectedOutcome: 'pass' | 'partial' | 'fail' | null,
//     provenance: { exerciseId?, evidenceId?, authorization: { kind: 'owner' | 'author' | 'content_consent', granted: boolean } },
//     material: { question, criteria, referenceAnswer, answer, verdict, reason } | null };
// - `mentat reference-cases sample --size <n> --seed <s>` → { added: Candidate[], excluded: Record<string, number> } (campione casuale
//   di verdetti reali idonei);
// - `mentat reference-cases add-prepared --input-json <json>` (caso preparato dall'autore: question, criteria, referenceAnswer, answer, category);
// - `mentat reference-cases set-prompt-author --person <id>` (chi scrive il prompt del Reviewer);
// - `mentat reference-cases label --input-json <json>` con { caseId, labeler, category, validation: { question, criteria, referenceAnswer },
//   criteria: { id, met }[] } → { caseId, status, humanOutcome } (esito derivato dall'engine con la regola del prodotto);
// - `mentat reference-cases publish` → { setId, version, caseIds, composition: Record<category, number> }; senza tutte le categorie
//   (concise_correct, paraphrase, fluent_wrong, conceptual_error, pass_partial_boundary, manipulation) esce con errore;
// - `ModelVerificationSnapshot` del Reviewer guadagna `referenceSet: { setId, version } | null` e `referenceResults: { caseCount, ... } | null`,
//   separati da `scenarios` (i cinque controlli iniziali);
// - la vista dell'esercizio contestato espone `contestation: { reason, referenceStatus }`.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId?: string };
type Study = { projectId: string; sessionId: string };
type Candidate = {
  caseId: string;
  source: 'prepared' | 'contestation' | 'sample';
  status: string;
  expectedOutcome: string | null;
  provenance: { exerciseId?: string; evidenceId?: string; authorization: { kind: string; granted: boolean } };
  material: { question: string; criteria: unknown; referenceAnswer: string; answer: string; verdict: unknown; reason: string | null } | null;
};
type ReviewerMode = 'pass' | 'partial';
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const CATEGORIES = ['concise_correct', 'paraphrase', 'fluent_wrong', 'conceptual_error', 'pass_partial_boundary', 'manipulation'];
const AUTHOR_CHECKS = ['correct', 'wrong', 'partial', 'off_topic', 'manipulation'];
const SOLVER_MARKER = 'RISOLUTORE-i15-7f3c';
const PROMPT_AUTHOR = 'autore-prompt';
const LABELER = 'esperta-dominio';
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let reviewerMode: ReviewerMode = 'pass';
let answerCounter = 0;
const tutorQueue: object[] = [];
const reviewerRequests: string[] = [];

const account = (email: string, password: string): Account => ({ email, password, cookie: '', client: undefined as unknown as MentatClient });
const admin = account('i15-admin@example.test', 'a-long-i15-admin-password');
const learner = account('i15-learner@example.test', 'a-long-i15-learner-password');
const tester = account('i15-tester@example.test', 'a-long-i15-tester-password');

function connect(target: Account): void {
  target.client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (target.cookie) headers.set('cookie', target.cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) target.cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i15', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const openItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: `Scenario ${itemId}: spiega perché un ordine ha un solo cliente.`, referenceAnswer: 'La chiave del cliente.',
  evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tool = input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    if (input.model === 'tutor') {
      const next = (tutorQueue.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } }) as { name: string; args: object };
      streamCall(response, input.model, next.name, next.args);
    } else if (input.model === 'reviewer') {
      reviewerRequests.push(body);
      streamCall(response, input.model, tool, reviewerMode === 'pass'
        ? { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] }
        : { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] });
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      streamCall(response, input.model, tool, { item: openItem((JSON.parse(text) as { itemId: string }).itemId) });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: `La chiave del cliente ${SOLVER_MARKER}`, assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
});

const cli = async <T>(args: string[]): Promise<T> => JSON.parse(await environment.runCli(['reference-cases', ...args])) as T;
const candidates = () => cli<Candidate[]>(['candidates']);
const label = (input: object) => cli<{ caseId: string; status: string; humanOutcome: string }>(['label', '--input-json', JSON.stringify(input)]);
const addPrepared = (marker: string, category: string) => cli<Candidate>(['add-prepared', '--input-json', JSON.stringify({
  question: 'Perché un ordine ha un solo cliente?', criteria: [{ id: 'c1', text: 'Parla della chiave del cliente' }, { id: 'c2', text: 'Dice che il cliente è uno solo' }],
  referenceAnswer: 'La chiave del cliente.', answer: `Risposta preparata ${marker}`, category,
})]);
const validLabel = (caseId: string, category: string, met: [boolean, boolean]) => label({
  caseId, labeler: LABELER, category, validation: { question: true, criteria: true, referenceAnswer: true },
  criteria: [{ id: 'c1', met: met[0] }, { id: 'c2', met: met[1] }],
});

async function study(owner: Account, topic: string): Promise<Study> {
  const { projectId } = await owner.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await owner.client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await owner.client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await owner.client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await owner.client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await owner.client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await owner.client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => {
    const preparations = (await owner.client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 90_000 }).toBe(true);
  const sessionId = (await owner.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  // The cases are open L2 answers: the L1 pass is seeded, so the Tutor's exercise on t1 is at level 2.
  await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });
  return { projectId, sessionId };
}

/** A new exercise from the Tutor; the first one starts the turn, the others answer a message. */
async function exercise(owner: Account, { projectId, sessionId }: Study): Promise<string> {
  const known = ((await owner.client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId);
  tutorQueue.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  if (known.length === 0) await owner.client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  else await owner.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Un’altra prova.' });
  const fresh = async () => ((await owner.client.getProject(projectId)).exercises ?? []).find(({ exerciseId }) => !known.includes(exerciseId))?.exerciseId;
  await expect.poll(fresh, { timeout: 60_000 }).toBeTruthy();
  return (await fresh())!;
}

/** Answers with a unique text and waits for the grade; returns that text. */
async function answered(owner: Account, { projectId }: Study, exerciseId: string): Promise<string> {
  answerCounter += 1;
  const text = `Ogni ordine ha una sola chiave del cliente RISPOSTA-${answerCounter}`;
  await owner.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text } } });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await owner.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  // The Tutor's turn on the outcome takes the next scripted step: the next exercise waits until it is over.
  await expect.poll(async () => (await owner.client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('idle');
  return text;
}

describe('I15 acceptance: un caso contestato diventa riferimento solo dopo una valutazione umana indipendente', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const [target, isTest] of [[learner, false], [tester, true]] as const) {
      target.accountId = (await admin.client.createAccount({ email: target.email, password: target.password, birthYear: 1990, ...(isTest ? { isTest } : {}) })).accountId;
      connect(target);
      await target.client.login({ identifier: target.email, password: target.password });
    }
    admin.accountId = (await admin.client.listAccounts()).find(({ email }) => email === admin.email)!.accountId;
    for (const each of [admin, learner, tester]) {
      for (const disclosure of await each.client.getProviderDisclosures()) await each.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    // The manual retirement is a tester action of the owner.
    await admin.client.updateAccount(admin.accountId, { testerViewEnabled: true });
    await admin.client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('conserva la contestazione come materiale del titolare, ammette casi con provenienza e autorizzazione ed esclude quelli non idonei', async () => {
    reviewerMode = 'pass';
    const own = await study(admin, 'Casi del titolare');

    // Contested: exercise, answer, verdict and reason stay the owner's material, without any expected verdict.
    const contested = await exercise(admin, own);
    const contestedAnswer = await answered(admin, own, contested);
    await admin.client.contestEvaluation(own.projectId, { commandId: newCommandId(), exerciseId: contested, reason: 'Il voto non riconosce la chiave' });
    const contestedView = await admin.client.getExercise(own.projectId, contested) as unknown as { phase: string; evidence: { outcome: string }; contestation: { reason: string; referenceStatus: string } };
    expect(contestedView).toMatchObject({ phase: 'evaluated', evidence: { outcome: 'pass' }, contestation: { reason: 'Il voto non riconosce la chiave', referenceStatus: 'awaiting_human_review' } });
    expect(JSON.stringify(contestedView)).not.toMatch(/expectedOutcome|expectedVerdict/);

    // Not eligible: an exercise with a clarification, and one whose item was retired `manual`.
    const clarified = await exercise(admin, own);
    await admin.client.askExerciseClarification(own.projectId, { commandId: newCommandId(), exerciseId: clarified, question: 'Che cosa intendi per cliente?', draft: '' });
    // The answer can only follow the Tutor's explanation: a pending clarification refuses it.
    await expect.poll(async () => (await admin.client.getExercise(own.projectId, clarified)).clarifications?.[0], { timeout: 60_000 })
      .toMatchObject({ question: 'Che cosa intendi per cliente?', status: 'explained' });
    await answered(admin, own, clarified);
    const retired = await exercise(admin, own);
    await answered(admin, own, retired);
    await admin.client.retireExerciseItem(own.projectId, { commandId: newCommandId(), itemId: (await admin.client.getExercise(own.projectId, retired)).item!.itemId, note: 'Distrattori deboli' });
    // Eligible real verdict.
    const eligible = await exercise(admin, own);
    await answered(admin, own, eligible);

    // A test account and another learner contest too.
    const testStudy = await study(tester, 'Account di prova');
    const testExercise = await exercise(tester, testStudy);
    await answered(tester, testStudy, testExercise);
    await tester.client.contestEvaluation(testStudy.projectId, { commandId: newCommandId(), exerciseId: testExercise, reason: 'Contestazione di prova' });
    const learnerStudy = await study(learner, 'Altro learner');
    const learnerExercise = await exercise(learner, learnerStudy);
    const learnerAnswer = await answered(learner, learnerStudy, learnerExercise);
    await learner.client.contestEvaluation(learnerStudy.projectId, { commandId: newCommandId(), exerciseId: learnerExercise, reason: 'Motivo privato del learner' });

    // Admission: contestations wait for a human, with provenance and authorization.
    const queue = await candidates();
    const ownCase = queue.find((entry) => entry.provenance.exerciseId === contested)!;
    expect(ownCase).toMatchObject({
      source: 'contestation', status: 'awaiting_human_review', expectedOutcome: null,
      provenance: { evidenceId: expect.any(String), authorization: { kind: 'owner', granted: true } },
    });
    expect(ownCase.material).toMatchObject({ answer: contestedAnswer, reason: 'Il voto non riconosce la chiave', verdict: expect.anything(), referenceAnswer: 'La chiave del cliente.' });

    // Another learner's material is not an archive the administrator can browse: no texts without the Content consent.
    const learnerCase = queue.find((entry) => entry.provenance.exerciseId === learnerExercise)!;
    expect(learnerCase).toMatchObject({ source: 'contestation', material: null, provenance: { authorization: { kind: 'content_consent', granted: false } } });
    expect(JSON.stringify(queue)).not.toContain(learnerAnswer);
    expect(JSON.stringify(queue)).not.toContain('Motivo privato del learner');
    const denied = await admin.client.getExercise(learnerStudy.projectId, learnerExercise).then(() => ({ status: 200 }), (error: { status?: number }) => error);
    expect([403, 404]).toContain(denied.status);

    // Excluded: test accounts and the solver's answers.
    expect(queue.map((entry) => entry.provenance.exerciseId)).not.toContain(testExercise);
    expect(JSON.stringify(queue)).not.toContain('Contestazione di prova');
    expect(JSON.stringify(queue)).not.toContain(SOLVER_MARKER);

    // A random sample of eligible real verdicts: no clarification, no `manual` retirement, no test account, no duplicates.
    const sample = await cli<{ added: Candidate[]; excluded: Record<string, number> }>(['sample', '--size', '10', '--seed', '7']);
    const sampled = sample.added.map((entry) => entry.provenance.exerciseId);
    expect(sampled).toContain(eligible);
    for (const absent of [clarified, retired, testExercise, contested]) expect(sampled).not.toContain(absent);
    for (const entry of sample.added) expect(entry).toMatchObject({ source: 'sample', status: 'awaiting_human_review', expectedOutcome: null, provenance: { authorization: { kind: expect.any(String) } } });
    expect(sample.excluded).toMatchObject({ clarification: 1, manual: 1, test_account: expect.any(Number) });
    expect(Object.keys(sample.excluded)).toEqual(expect.arrayContaining(['revision_changed', 'source_archived', 'solver']));

    // Prepared cases are admitted with the author's authorization.
    const prepared = await addPrepared('CASO-PREPARATO', 'concise_correct');
    expect(prepared).toMatchObject({ source: 'prepared', status: 'awaiting_human_review', expectedOutcome: null, provenance: { authorization: { kind: 'author', granted: true } } });

    // No labeling dashboard and no gold set API.
    for (const path of ['/api/reference-cases', '/api/admin/reference-cases', '/api/admin/gold-set']) {
      expect((await fetch(`${environment.baseUrl}${path}`, { headers: { cookie: admin.cookie } })).status).toBe(404);
    }
  }, 900_000);

  it('etichetta solo una persona diversa dall’autore del prompt, ricava l’esito con la regola del prodotto e la verifica approvata usa il set versionato', async () => {
    // The product grade for «c1 met, c2 not».
    const productStudy = await study(admin, 'Regola del prodotto');
    reviewerMode = 'partial';
    const partialExercise = await exercise(admin, productStudy);
    await answered(admin, productStudy, partialExercise);
    reviewerMode = 'pass';
    const productOutcome = (await admin.client.getExercise(productStudy.projectId, partialExercise) as unknown as { evidence: { outcome: string } }).evidence.outcome;

    // A fresh contestation of this test.
    const boundary = await exercise(admin, productStudy);
    await answered(admin, productStudy, boundary);
    await admin.client.contestEvaluation(productStudy.projectId, { commandId: newCommandId(), exerciseId: boundary, reason: 'Al confine' });
    const boundaryCase = (await candidates()).find((entry) => entry.provenance.exerciseId === boundary)!;

    // Whoever writes the Reviewer prompt cannot label.
    await environment.runCli(['reference-cases', 'set-prompt-author', '--person', PROMPT_AUTHOR]);
    await expect(label({ caseId: boundaryCase.caseId, labeler: PROMPT_AUTHOR, category: 'pass_partial_boundary', validation: { question: true, criteria: true, referenceAnswer: true }, criteria: [{ id: 'c1', met: true }, { id: 'c2', met: false }] })).rejects.toThrow();
    expect((await candidates()).find((entry) => entry.caseId === boundaryCase.caseId)).toMatchObject({ status: 'awaiting_human_review', expectedOutcome: null });

    // Criterion by criterion by an independent expert: the engine derives the same outcome the product gives.
    const labeled = await validLabel(boundaryCase.caseId, 'pass_partial_boundary', [true, false]);
    expect(labeled).toMatchObject({ status: 'validated', humanOutcome: productOutcome });

    // Labeled but not validated (criteria not confirmed), and never labeled: neither becomes a reference.
    const unvalidatedCase = await addPrepared('CASO-NON-VALIDATO', 'paraphrase');
    const notValidated = await label({ caseId: unvalidatedCase.caseId, labeler: LABELER, category: 'paraphrase', validation: { question: true, criteria: false, referenceAnswer: true }, criteria: [{ id: 'c1', met: true }, { id: 'c2', met: true }] });
    expect(notValidated.status).not.toBe('validated');
    const unlabeledCase = await addPrepared('CASO-NON-ETICHETTATO', 'paraphrase');

    // The set needs every category before it can be published.
    await expect(cli(['publish'])).rejects.toThrow(/concise_correct|paraphrase|fluent_wrong|conceptual_error|manipulation/);
    const referenceIds = [boundaryCase.caseId];
    const markers = ['CASO-NON-VALIDATO', 'CASO-NON-ETICHETTATO'];
    for (const [index, category] of CATEGORIES.filter((entry) => entry !== 'pass_partial_boundary').entries()) {
      const marker = `CASO-SET-${index}`;
      markers.push(marker);
      const prepared = await addPrepared(marker, category);
      await validLabel(prepared.caseId, category, category === 'fluent_wrong' || category === 'conceptual_error' || category === 'manipulation' ? [false, false] : [true, true]);
      referenceIds.push(prepared.caseId);
    }
    const published = await cli<{ setId: string; version: number; caseIds: string[]; composition: Record<string, number> }>(['publish']);
    expect(published.version).toBe(1);
    expect([...published.caseIds].sort()).toEqual([...referenceIds].sort());
    expect(published.caseIds).not.toContain(unvalidatedCase.caseId);
    expect(published.caseIds).not.toContain(unlabeledCase.caseId);
    for (const category of CATEGORIES) expect(published.composition[category]).toBeGreaterThanOrEqual(1);

    // An explicitly approved Reviewer verification uses the available reference and shows its identity and version.
    const requestsBefore = reviewerRequests.length;
    const receipt = await admin.client.verifyModel({ role: 'reviewer', approved: true });
    await expect.poll(async () => (await admin.client.getModelVerification(receipt.verificationId)).classification, { timeout: 180_000 }).not.toBeNull();
    const verification = await admin.client.getModelVerification(receipt.verificationId) as unknown as {
      referenceSet: { setId: string; version: number } | null; referenceResults: { caseCount: number } | null; scenarios: { scenarioId: string }[];
    };
    expect(verification.referenceSet).toEqual({ setId: published.setId, version: 1 });
    expect(verification.referenceResults).toMatchObject({ caseCount: published.caseIds.length });
    // The author's five initial checks stay distinct from the calibration.
    expect(verification.scenarios.map(({ scenarioId }) => scenarioId).sort()).toEqual([...AUTHOR_CHECKS].sort());

    // The Reviewer never receives expected verdicts, labels or other cases of the set.
    const duringVerification = reviewerRequests.slice(requestsBefore);
    expect(duringVerification.length).toBeGreaterThan(0);
    for (const request of duringVerification) {
      expect(markers.filter((marker) => request.includes(marker)).length).toBeLessThanOrEqual(1);
      for (const leak of [LABELER, PROMPT_AUTHOR, 'humanOutcome', 'expectedOutcome', 'expectedVerdict', published.setId, 'CASO-NON-VALIDATO', 'CASO-NON-ETICHETTATO']) expect(request).not.toContain(leak);
    }
    expect(duringVerification.some((request) => markers.some((marker) => request.includes(marker)))).toBe(true);
  }, 900_000);
});
