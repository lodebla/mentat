// File: tests/T25-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di T25, solo da ticket e spec; l'implementer può adattarlo annotando le modifiche in
// decisions/T25.md, senza indebolire i comportamenti verificati. Seam usati: API pubblica, CLI; provider sostituito solo al confine pi-ai
// (endpoint OpenAI-compatibile locale). Nessuna lettura di tabelle, testo dei prompt o gestori del worker.
//
// Reali (integration/mvp): `verifyModel({ role, approved: true })`, `mentat models verify <ruolo>`, `listModelConfigurations()`
// (`modelConfigId`, `verificationStatus`, `reverificationRequired`), snapshot della verifica (`classification`), Tutor con strumenti
// `ask | explain | artifact | exercise | next`, artefatti statici e blocchi `predict` nel log della conversazione, `conversation.nextStep`.
// API ipotizzate (adattare senza indebolire):
// - `mentat models revisions` → JSON `Record<ruolo, string>`: revisione corrente di prompt e regole di ogni ruolo, come la vede il codice;
// - `mentat models gate --base-revisions-json <json>` → JSON su stdout (anche quando blocca), uscita 0 se aperto e ≠ 0 se bloccato:
//   { status: 'open' | 'blocked',
//     checks: [{ kind: 'deterministic', runsModels: false }, { kind: 'model_suite', launch: 'approval_or_cli', startedByGate: false }],
//     roles: [{ role, revision, modelConfigId, requirement: 'satisfied' | 'missing' | 'stale' | 'failed', verificationId: string | null }] }
//   dove `roles` elenca soltanto i ruoli la cui revisione differisce dalla base (le verifiche «pertinenti»);
// - `environment.restart({ promptRevisions?: Partial<Record<ruolo, string>>, ruleRevision?: string })`: estensione dell'harness, come
//   l'esistente `reviewerPromptVersion`, che simula una modifica di prompt (per ruolo) o delle regole del loop (ruolo `tutor`).
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Role = 'tutor' | 'roadmap_generator' | 'exercise_generator' | 'artifact_generator' | 'solver' | 'continuity_summary';
type ScriptedCall = { name: string; args: object };
type GateRole = { role: string; revision: string; modelConfigId: string; requirement: 'satisfied' | 'missing' | 'stale' | 'failed'; verificationId: string | null };
type GateReport = { status: 'open' | 'blocked'; checks: { kind: string; runsModels?: boolean; launch?: string; startedByGate?: boolean }[]; roles: GateRole[] };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Artifact = { type: string; status: string; svg?: string; source?: string; controls?: { kind: string }[]; artifactId: string };
type Entry = { seq: number; author: string; text: string; action?: string; artifacts?: (Artifact & { question?: string; options?: string[]; reveal?: { text: string; artifacts?: Artifact[] }; choice?: number })[] };

const ADMIN = { email: 't25-admin@example.test', password: 'a-long-t25-admin-password' };
const QUIET_MS = 8_000;

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let endpointCredentialId = '';
const tutorScripts: ScriptedCall[][] = [];
const requests: { model: string; body: string }[] = [];

// The five JSON examples of §12 of the specification, verbatim.
const EXAMPLES = {
  explain: { tool: 'explain', arguments: { conceptId: 'consistent-hashing', intent: 'explain_node_removal', presentation: {
    message: 'Con consistent hashing, rimuovere un nodo richiede di riallocare soprattutto le chiavi appartenenti alla sua porzione dell\'anello.',
    artifacts: [{ type: 'diagram', goal: 'Confrontare la redistribuzione delle chiavi prima e dopo la rimozione di un nodo' }] } } },
  ask: { tool: 'ask', arguments: { conceptId: 'load-balancing', intent: 'elicit_reasoning', presentation: {
    message: 'Guarda questa architettura. Un server sta ricevendo quasi tutto il traffico. Cosa modificheresti?',
    artifacts: [{ type: 'diagram', goal: 'Mostrare tre application server con traffico fortemente sbilanciato' }] }, response: { kind: 'free_text' } } },
  artifact: { tool: 'artifact', arguments: { conceptId: 'database-replication', intent: 'predict_stale_read', presentation: { message: 'Prima di guardare i numeri, prova a prevedere.' },
    artifact: { type: 'predict', question: 'Un utente modifica il profilo e lo rilegge da una replica 50 ms dopo. La replica è in ritardo di 200 ms. Cosa vede?',
      options: ['Il profilo nuovo', 'Il profilo vecchio', 'Dipende dal browser'],
      reveal: { text: 'Vede il profilo vecchio: la lettura arriva alla replica prima della modifica.',
        chart: { type: 'interactive_chart', goal: 'Mostrare, al variare del ritardo della replica e del tempo tra scrittura e lettura, quando la lettura restituisce il dato vecchio' } } } } },
  exercise: { tool: 'exercise', arguments: { conceptId: 'database-replication', intent: 'test_application', presentation: { message: 'Vediamo se ti torna con un caso concreto.' },
    knowledgeTarget: 'replication-lag', level: 2 } },
  next: { tool: 'next', arguments: { reason: 'objective_met' } },
} as const;
const call = (example: { tool: string; arguments: object }): ScriptedCall => ({ name: example.tool, args: example.arguments });

// --- Artifact generator outputs, chosen by a `CAP:<key>` marker in the goal of the request.
const slider = { input: 'range', min: 1, max: 4, step: 1 };
const points = Array.from({ length: 8 }, (_, index) => ({ x: index + 1, g: index % 2 === 0 ? 'a' : 'b', d: `2024-0${(index % 6) + 1}-15` }));
/** A chart whose slider `k` changes the drawing, with fixed domains; `extra` adds the capability under test. IPOTESI: le specifiche
 *  d'esempio superano gli altri controlli (campione, avvisi, disegno non vuoto); l'implementer può ritoccarle, non la capacità provata. */
const chartSpec = (extra: { transform?: object[]; encoding?: object; mark?: string; params?: object[]; calculate?: string }) => JSON.stringify({
  params: extra.params ?? [{ name: 'k', value: 2, bind: slider }],
  data: { values: points },
  transform: [{ calculate: extra.calculate ?? 'datum.x * k', as: 'v' }, ...(extra.transform ?? [])],
  mark: extra.mark ?? 'line',
  encoding: extra.encoding ?? { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 9] } }, y: { field: 'v', type: 'quantitative', scale: { domain: [0, 40] } } },
});
const y = (field: string, domain: [number, number] = [0, 400]) => ({ x: { field: 'x', type: 'quantitative', scale: { domain: [0, 9] } }, y: { field, type: 'quantitative', scale: { domain } } });
/** One explicit case for every admitted chart capability: transforms, controls, and one writable function per family.
 *  IPOTESI: «capacità» = trasformazione, controllo e famiglia di funzioni dell'elenco di permessi della spec; non un caso per ogni funzione. */
const ALLOWED_CHARTS: Record<string, string> = {
  'transform-calculate': chartSpec({}),
  'transform-filter': chartSpec({ transform: [{ filter: 'datum.v > 4' }] }),
  'transform-aggregate': chartSpec({ transform: [{ aggregate: [{ op: 'sum', field: 'v', as: 'total' }], groupby: ['g'] }], mark: 'bar',
    encoding: { x: { field: 'g', type: 'nominal' }, y: { field: 'total', type: 'quantitative', scale: { domain: [0, 200] } } } }),
  'transform-bin': chartSpec({ transform: [{ bin: { maxbins: 10 }, field: 'v', as: 'b' }], mark: 'bar',
    encoding: { x: { field: 'b', type: 'quantitative', scale: { domain: [0, 40] } }, y: { aggregate: 'count', type: 'quantitative', scale: { domain: [0, 8] } } } }),
  'transform-timeUnit': chartSpec({ transform: [{ timeUnit: 'month', field: 'd', as: 'm' }], encoding: { x: { field: 'm', type: 'temporal' }, y: { field: 'v', type: 'quantitative', scale: { domain: [0, 40] } } } }),
  'transform-fold': chartSpec({ transform: [{ fold: ['v', 'x'], as: ['key', 'value'] }], encoding: { ...y('value', [0, 40]), color: { field: 'key', type: 'nominal' } } }),
  'transform-joinaggregate': chartSpec({ transform: [{ joinaggregate: [{ op: 'mean', field: 'v', as: 'm' }] }], encoding: y('m', [0, 40]) }),
  'transform-window': chartSpec({ transform: [{ window: [{ op: 'sum', field: 'v', as: 'cum' }], sort: [{ field: 'x' }] }], encoding: y('cum') }),
  'transform-stack': chartSpec({ transform: [{ stack: 'v', groupby: ['x'], as: ['v0', 'v1'] }], mark: 'bar', encoding: y('v1', [0, 40]) }),
  'transform-density': chartSpec({ transform: [{ density: 'v', steps: 50, extent: [0, 40] }], mark: 'area',
    encoding: { x: { field: 'value', type: 'quantitative', scale: { domain: [0, 40] } }, y: { field: 'density', type: 'quantitative', scale: { domain: [0, 0.2] } } } }),
  'transform-regression': chartSpec({ transform: [{ regression: 'v', on: 'x' }], encoding: y('v', [0, 40]) }),
  'transform-loess': chartSpec({ transform: [{ loess: 'v', on: 'x' }], encoding: y('v', [0, 40]) }),
  'transform-quantile': chartSpec({ transform: [{ quantile: 'v', step: 0.05 }],
    encoding: { x: { field: 'prob', type: 'quantitative', scale: { domain: [0, 1] } }, y: { field: 'value', type: 'quantitative', scale: { domain: [0, 40] } } } }),
  'transform-impute': chartSpec({ transform: [{ impute: 'v', key: 'x', value: 0 }], encoding: y('v', [0, 40]) }),
  'transform-extent': chartSpec({ transform: [{ extent: 'v', param: 'range' }], encoding: y('v', [0, 40]) }),
  'control-slider': chartSpec({}),
  'control-menu': chartSpec({ params: [{ name: 'k', value: 2, bind: { input: 'select', options: [1, 2, 3] } }] }),
  'function-math': chartSpec({ calculate: 'clamp(pow(datum.x, 1) * k, 0, 40)' }),
  'function-distribution': chartSpec({ calculate: 'densityNormal(datum.x / k) * 40', encoding: y('v', [0, 40]) }),
  'function-logic': chartSpec({ calculate: 'if(isFinite(datum.x) && datum.x > k, datum.x * k, k)' }),
  'function-conversion': chartSpec({ calculate: 'toNumber(toString(datum.x)) * k' }),
  'function-text': chartSpec({ calculate: 'length(upper(pad(toString(datum.x), k, "0", "left"))) * k' }),
  'function-date': chartSpec({ calculate: 'month(datetime(2024, datum.x - 1, 1)) * k' }),
  'function-array': chartSpec({ calculate: 'peek([datum.x, datum.x * k])' }),
};
/** Capabilities outside the allowlist: none may become a confirmed fact. */
const FORBIDDEN_CHARTS: Record<string, string> = {
  'transform-sample': chartSpec({ transform: [{ sample: 4 }] }),
  'transform-flatten': chartSpec({ transform: [{ flatten: ['g'] }] }),
  'transform-pivot': chartSpec({ transform: [{ pivot: 'g', value: 'v', groupby: ['x'] }] }),
  'transform-lookup': chartSpec({ transform: [{ lookup: 'g', from: { data: { values: [{ g: 'a', w: 1 }] }, key: 'g', fields: ['w'] } }] }),
  'control-checkbox': chartSpec({ params: [{ name: 'k', value: true, bind: { input: 'checkbox' } }], calculate: 'datum.x * (k ? 2 : 1)' }),
  'control-selection': chartSpec({ params: [{ name: 'k', value: 2, bind: slider }, { name: 'pick', select: 'point' }] }),
  'function-random': chartSpec({ calculate: 'datum.x * k + random()' }),
  'function-regex': chartSpec({ calculate: 'test(/a/, datum.g) ? datum.x * k : k' }),
  'mark-image': chartSpec({ mark: 'image' }),
};
/** One explicit case per admitted diagram type (§«Diagrammi»), and types outside the list. */
const ALLOWED_DIAGRAMS: Record<string, string> = {
  flowchart: 'flowchart LR\n  primario[Primario] --> replica[Replica]',
  sequence: 'sequenceDiagram\n  Client->>Primario: scrittura\n  Primario->>Replica: copia',
  state: 'stateDiagram-v2\n  [*] --> Allineata\n  Allineata --> InRitardo\n  InRitardo --> Allineata',
  class: 'classDiagram\n  class Primario\n  class Replica\n  Primario --> Replica',
  er: 'erDiagram\n  CLIENTE ||--o{ ORDINE : effettua',
};
const FORBIDDEN_DIAGRAMS: Record<string, string> = {
  pie: 'pie title Traffico\n  "A" : 80\n  "B" : 20',
  gantt: 'gantt\n  title Piano\n  section Fase\n  Compito :a1, 2024-01-01, 3d',
  mindmap: 'mindmap\n  root((Replica))\n    Ritardo',
};
const allGeneratorOutputs: Record<string, object> = {
  ...Object.fromEntries(Object.entries({ ...ALLOWED_CHARTS, ...FORBIDDEN_CHARTS }).map(([key, source]) => [`chart:${key}`, { type: 'interactive_chart', source, semanticSummary: `Grafico ${key}.` }])),
  ...Object.fromEntries(Object.entries({ ...ALLOWED_DIAGRAMS, ...FORBIDDEN_DIAGRAMS }).map(([key, source]) => [`diagram:${key}`, { type: 'diagram', source, semanticSummary: `Diagramma ${key}.` }])),
};
const DEFAULT_DIAGRAM = { type: 'diagram', source: ALLOWED_DIAGRAMS.flowchart, semanticSummary: 'Il primario invia le scritture alla replica.' };
const DEFAULT_CHART = { type: 'interactive_chart', source: ALLOWED_CHARTS['control-slider'], semanticSummary: 'Il ritardo cresce con il carico.' };

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 't25', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const serialized = JSON.stringify(args);
  const half = Math.ceil(serialized.length / 2);
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: serialized.slice(0, half) } }] }, null));
  response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: serialized.slice(half) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

function plainText(response: ServerResponse, model: string): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({ id: 't25', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: 'Ecco.' }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ id: 't25', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  response.end('data: [DONE]\n\n');
}

const userText = (input: ProviderInput) => {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
};
type RequestData = { context?: { performances?: { id: string; statement: string }[] }; itemId?: string; targetId?: string; type?: string; draft?: unknown };
const parsed = (text: string): RequestData => { try { return JSON.parse(text.replace(/^<dati_non_attendibili>|<\/dati_non_attendibili>$/g, '')) as RequestData; } catch { return {}; } };

const openItem = (itemId: string, target: string) => ({
  itemId, knowledgeTarget: target, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'open_short',
  prompt: `Scenario ${target}: una lettura arriva alla replica prima della scrittura; che cosa vede?`, referenceAnswer: 'RIFERIMENTO-T25 il dato vecchio',
  evaluation: { criteria: [{ id: 'c1', text: 'CRITERIO-T25 nomina il dato vecchio', measurement: 'recall' }, { id: 'c2', text: 'Collega al ritardo', measurement: 'recall' }] },
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    requests.push({ model: input.model, body });
    const tool = input.tools[0]?.function.name ?? '';
    const text = userText(input);
    const data = parsed(text);
    if (input.model === 'tutor') {
      const script = tutorScripts.shift() ?? [{ name: 'explain', args: { conceptId: 'database-replication', intent: 'Spiegare', presentation: { message: 'Spiegazione di riserva.' } } }];
      streamCall(response, input.model, script[0]!.name, script[0]!.args);
    } else if (input.model === 'artifact') {
      const marker = /CAP:([a-z]+:[A-Za-z-]+)/.exec(body)?.[1];
      // T25: the requested type is the `type` of the request data; the tool schema in every body names `interactive_chart`.
      streamCall(response, input.model, tool, (marker && allGeneratorOutputs[marker]) ?? (data.type === 'interactive_chart' ? DEFAULT_CHART : DEFAULT_DIAGRAM));
    } else if (input.model === 'roadmap-examples') {
      // The roadmap of the §12 examples: one concept per example, `replication-lag` at level 2 for the exercise.
      const confirmed = (data.context?.performances ?? []) as { id: string; statement: string }[];
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: ['consistent-hashing', 'load-balancing', 'database-replication'].map((id) => ({ id, title: id, estimatedMinutes: 30, prerequisiteIds: [] })),
        targets: [
          { id: 'ring-removal', conceptId: 'consistent-hashing', revision: '1', statement: 'Spiegare la rimozione di un nodo', requiredLevel: 2 },
          { id: 'imbalance', conceptId: 'load-balancing', revision: '1', statement: 'Correggere uno sbilanciamento', requiredLevel: 2 },
          { id: 'replication-lag', conceptId: 'database-replication', revision: '1', statement: 'Prevedere una lettura in ritardo', requiredLevel: 2 },
        ],
        performances: confirmed.map(({ id, statement }) => ({ id, description: statement, conceptIds: ['database-replication'] })),
      });
    } else if (input.model === 'roadmap-ok') {
      // As in T24: three targets of one concept, a roadmap without warnings that the verification scenario accepts.
      const confirmed = (data.context?.performances ?? [{ id: crypto.randomUUID(), statement: 'Scrivere query' }]) as { id: string; statement: string }[];
      streamCall(response, input.model, tool, {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: ['t1', 't2', 't3'].map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare una join (${id})`, requiredLevel: 2 })),
        performances: confirmed.map(({ id, statement }) => ({ id, description: statement, conceptIds: ['joins'] })),
      });
    } else if (input.model === 'generator-plain') {
      plainText(response, input.model);
    } else if (input.model === 'generator' && tool === 'submit_exercise_draft') {
      streamCall(response, input.model, tool, { item: openItem(data.itemId ?? 't25-item', data.targetId ?? 'replication-lag') });
    } else if (input.model === 'generator' && tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft });
    } else if (input.model === 'solver') {
      streamCall(response, input.model, tool, { answer: 'Il dato vecchio', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else if (input.model === 'summary-any' || input.model === 'summary-other') {
      streamCall(response, input.model, tool, { summary: 'Riassunto qualsiasi della sessione.' });
    } else {
      response.writeHead(400).end('Unexpected model.');
    }
  });
});

function connect(): void {
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function restart(options: object): Promise<void> {
  await (environment.restart as (options?: object) => Promise<void>)(options);
  cookie = '';
  connect();
  await client.login({ identifier: ADMIN.email, password: ADMIN.password });
}

async function configure(role: Role, model: string): Promise<string> {
  const receipt = await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  return receipt.modelConfigId;
}

async function classified(verificationId: string): Promise<string | null> {
  await expect.poll(async () => (await client.getModelVerification(verificationId)).status, { timeout: 180_000 }).not.toMatch(/^(queued|running)$/);
  return (await client.getModelVerification(verificationId)).classification;
}

const revisions = async () => JSON.parse(await environment.runCli(['models', 'revisions'])) as Record<string, string>;

/** Runs the gate; a blocked gate exits non-zero and still prints its report. */
async function gate(base: Record<string, string>): Promise<{ exitedZero: boolean; report: GateReport }> {
  try {
    return { exitedZero: true, report: JSON.parse(await environment.runCli(['models', 'gate', '--base-revisions-json', JSON.stringify(base)])) as GateReport };
  } catch (error) {
    // IPOTESI: il rapporto è su stdout e stderr è vuoto, quindi il messaggio d'errore dell'harness riporta il JSON dopo la prima riga.
    const message = (error as Error).message;
    return { exitedZero: false, report: JSON.parse(message.slice(message.indexOf('\n') + 1)) as GateReport };
  }
}
const roleOf = (report: GateReport, role: string) => report.roles.find((entry) => entry.role === role);
const configurationOf = async (role: Role) => (await client.listModelConfigurations()).find((entry) => entry.role === role)!;

// --- Conversation helpers (public API only).
async function study(topic: string, nodeId: string, roadmap: boolean): Promise<{ projectId: string; sessionId: string }> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Sistemi distribuiti', expectedCapabilities: 'Ragionare sulle repliche' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  if (roadmap) {
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: crypto.randomUUID(), statement: 'Ragionare sulle repliche' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
    }, { timeout: 120_000 }).toBe(true);
  }
  const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId })).refs.sessionId!;
  return { projectId, sessionId };
}

/** The whole event history of a project, page by page (T25: the API serves at most 100 events a page). */
async function history(projectId: string): Promise<string> {
  const pages: unknown[] = [];
  let before: number | undefined;
  do {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    pages.push(page.events);
    before = page.nextBefore ?? undefined;
  } while (before !== undefined);
  return JSON.stringify(pages);
}
const entries = async (projectId: string) => ((await client.getProject(projectId)).conversation?.entries ?? []) as unknown as Entry[];
const tutorEntry = async (projectId: string, text: string) => (await entries(projectId)).find((entry) => entry.author === 'tutor' && entry.text === text);

/** The learner writes; the scripted provider answers with `script` (one call per invocation, corrections included). */
async function turn(projectId: string, sessionId: string, text: string, ...script: ScriptedCall[]): Promise<void> {
  for (const scripted of script) tutorScripts.push([scripted]);
  // T25: the snapshot carries the latest 50 entries only, so progress is counted by sequence, not by length.
  const before = (await entries(projectId)).at(-1)?.seq ?? 0;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(async () => {
    const conversation = (await client.getProject(projectId)).conversation;
    const fresh = ((conversation?.entries ?? []) as unknown as Entry[]).filter((entry) => entry.seq > before);
    return fresh.length > 1 || conversation?.status === 'failed' || conversation?.nextStep !== undefined
      ? conversation?.status : 'waiting';
  }, { timeout: 120_000 }).toMatch(/^(idle|failed)$/);
  tutorScripts.length = 0;
}

/** Waits until every artifact of the entry has left `pending`. */
async function settledArtifacts(projectId: string, text: string): Promise<Artifact[]> {
  await expect.poll(async () => {
    const found = await tutorEntry(projectId, text);
    return found?.artifacts && found.artifacts.length > 0 && found.artifacts.every((artifact) => artifact.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
  return (await tutorEntry(projectId, text))!.artifacts as Artifact[];
}

describe('T25 acceptance: gate delle modifiche a prompt e regole, JSON di esempio e capacità ammesse ai seam approvati', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    connect();
    await client.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN.email, password: ADMIN.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['tutor', 'tutor'], ['roadmap_generator', 'roadmap-examples'], ['exercise_generator', 'generator'], ['solver', 'solver'],
      ['artifact_generator', 'artifact'], ['continuity_summary', 'summary-any']] as const) await configure(role, model);
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('i cinque JSON di esempio della spec attraversano l’API fino all’azione attesa; argomenti invalidi non diventano mai un’azione', async () => {
    // explain + diagram.
    const hashing = await study('Consistent hashing', 'consistent-hashing', true);
    await turn(hashing.projectId, hashing.sessionId, 'Cosa succede se tolgo un nodo?', call(EXAMPLES.explain));
    const explain = (await tutorEntry(hashing.projectId, EXAMPLES.explain.arguments.presentation.message))!;
    expect(explain.action).toBe('explain');
    const [explainDiagram] = await settledArtifacts(hashing.projectId, EXAMPLES.explain.arguments.presentation.message);
    expect(explainDiagram).toMatchObject({ type: 'diagram', status: 'ready' });
    expect(explainDiagram!.svg).toContain('<svg');

    // ask + diagram, then next: the code, not the Tutor, decides the following step.
    const balancing = await study('Bilanciamento', 'load-balancing', true);
    await turn(balancing.projectId, balancing.sessionId, 'Fammi una domanda', call(EXAMPLES.ask));
    expect((await tutorEntry(balancing.projectId, EXAMPLES.ask.arguments.presentation.message))?.action).toBe('ask');
    const [askDiagram] = await settledArtifacts(balancing.projectId, EXAMPLES.ask.arguments.presentation.message);
    expect(askDiagram).toMatchObject({ type: 'diagram', status: 'ready' });
    await turn(balancing.projectId, balancing.sessionId, 'Sposterei il traffico sugli altri due server', call(EXAMPLES.next));
    const afterNext = (await client.getProject(balancing.projectId)).conversation!;
    expect(afterNext.nextStep).toMatchObject({ reason: 'objective_met', proposal: { kind: expect.any(String) } });

    // artifact `predict` with an interactive reveal: result and chart only after the choice.
    const replication = await study('Repliche', 'database-replication', true);
    const predictMessage = EXAMPLES.artifact.arguments.presentation.message;
    await turn(replication.projectId, replication.sessionId, 'Mettimi alla prova sulle repliche', call(EXAMPLES.artifact));
    const predictEntry = (await tutorEntry(replication.projectId, predictMessage))!;
    expect(predictEntry.action).toBe('artifact');
    const block = predictEntry.artifacts!.find((artifact) => artifact.type === 'predict')!;
    expect(block).toMatchObject({ question: EXAMPLES.artifact.arguments.artifact.question, options: [...EXAMPLES.artifact.arguments.artifact.options] });
    expect(block).not.toHaveProperty('reveal');
    expect(JSON.stringify(await client.getProject(replication.projectId))).not.toContain(EXAMPLES.artifact.arguments.artifact.reveal.text);
    await client.recordArtifactInteraction(replication.projectId, { commandId: newCommandId(), artifactId: block.artifactId, choice: 2 });
    await expect.poll(async () => (await tutorEntry(replication.projectId, predictMessage))!.artifacts!.find((artifact) => artifact.type === 'predict')!.reveal?.artifacts?.[0]?.status,
      { timeout: 120_000 }).toBe('ready');
    const revealed = (await tutorEntry(replication.projectId, predictMessage))!.artifacts!.find((artifact) => artifact.type === 'predict')!;
    expect(revealed).toMatchObject({ choice: 2, reveal: { text: EXAMPLES.artifact.arguments.artifact.reveal.text, artifacts: [{ type: 'interactive_chart', status: 'ready' }] } });
    expect(revealed.reveal!.artifacts![0]!.controls?.[0]).toMatchObject({ kind: 'slider' });

    // exercise: an administration of the system-chosen pool item on the requested target and level; criteria and reference stay hidden.
    const known = ((await client.getProject(replication.projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId);
    await turn(replication.projectId, replication.sessionId, 'Dammi un esercizio', call(EXAMPLES.exercise));
    expect((await tutorEntry(replication.projectId, EXAMPLES.exercise.arguments.presentation.message))?.action).toBe('exercise');
    const administered = ((await client.getProject(replication.projectId)).exercises ?? []).find(({ exerciseId }) => !known.includes(exerciseId));
    expect(administered).toBeDefined();
    const exerciseView = await client.getExercise(replication.projectId, administered!.exerciseId);
    // T25: la vista dell'esercizio porta il target in `targetId` (contratto esistente) e il livello in `item.level`.
    expect(exerciseView).toMatchObject({ targetId: 'replication-lag', item: { level: 2 } });
    expect(JSON.stringify(exerciseView)).not.toMatch(/RIFERIMENTO-T25|CRITERIO-T25/);

    // Invalid arguments: a correction, then the corrected action; the invalid version never becomes a fact.
    const sandbox = await study('Argomenti invalidi', 'node-a', false);
    const invalidMessage = 'MESSAGGIO-INVALIDO-T25';
    const invalid: ScriptedCall[] = [
      { name: 'ask', args: { conceptId: 'node-a', intent: 'x', presentation: { message: invalidMessage }, response: { kind: 'voice' } } },
      { name: 'artifact', args: { conceptId: 'node-a', intent: 'x', presentation: { message: invalidMessage }, artifact: { type: 'predict', question: 'Q?', options: ['solo una'], reveal: { text: 'r' } } } },
      { name: 'exercise', args: { conceptId: 'node-a', intent: 'x', presentation: { message: invalidMessage }, knowledgeTarget: 't1', level: 4 } },
      { name: 'next', args: { reason: 'bored' } },
      { name: 'explain', args: { conceptId: 'node-a', intent: 'x', presentation: { message: invalidMessage, artifacts: [{ type: 'image', goal: 'Una foto' }] } } },
    ];
    for (const [index, wrong] of invalid.entries()) {
      const corrected = `Correzione ${index + 1}`;
      await turn(sandbox.projectId, sandbox.sessionId, `Domanda ${index + 1}`, wrong, { name: 'ask', args: { conceptId: 'node-a', intent: 'Verificare', presentation: { message: corrected }, response: { kind: 'free_text' } } });
      expect((await tutorEntry(sandbox.projectId, corrected))?.action).toBe('ask');
    }
    // Every correction exhausted: a failed turn, never an invented action.
    const beforeFailure = (await entries(sandbox.projectId)).filter((entry) => entry.author === 'tutor').length;
    await turn(sandbox.projectId, sandbox.sessionId, 'Ultima domanda', ...Array.from({ length: 4 }, () => invalid[0]!));
    // IPOTESI: il guasto del turno (spec: «terza correzione respinta → guasto senza azione inventata») si legge `conversation.status: 'failed'`.
    expect((await client.getProject(sandbox.projectId)).conversation?.status).toBe('failed');
    expect((await entries(sandbox.projectId)).filter((entry) => entry.author === 'tutor').length).toBe(beforeFailure);
    const sandboxFacts = JSON.stringify(await client.getProject(sandbox.projectId)) + await history(sandbox.projectId);
    expect(sandboxFacts).not.toContain(invalidMessage);
    expect(sandboxFacts).not.toContain('Una foto');
    expect((await client.getProject(sandbox.projectId)).conversation?.nextStep).toBeUndefined();
  }, 1_500_000);

  it('ogni capacità ammessa di grafico e ogni tipo di diagramma ha un caso esplicito; quelli fuori elenco non diventano fatti confermati', async () => {
    const { projectId, sessionId } = await study('Capacità', 'node-a', false);
    const chartCase = (key: string): ScriptedCall => ({ name: 'artifact', args: { conceptId: 'node-a', intent: 'Esplorare', presentation: { message: `Grafico ${key}` },
      artifact: { type: 'interactive_chart', goal: `CAP:chart:${key} mostrare il ritardo` } } });
    // `ask` carries fixed diagrams without counting toward the run of ordinary `explain`.
    const diagramCase = (key: string): ScriptedCall => ({ name: 'ask', args: { conceptId: 'node-a', intent: 'Osservare', presentation: { message: `Diagramma ${key}`,
      artifacts: [{ type: 'diagram', goal: `CAP:diagram:${key} mostrare la replica` }] }, response: { kind: 'free_text' } } });

    for (const key of Object.keys(ALLOWED_CHARTS)) {
      await turn(projectId, sessionId, `Mostrami ${key}`, chartCase(key));
      const [chart] = await settledArtifacts(projectId, `Grafico ${key}`);
      expect.soft(chart, key).toMatchObject({ type: 'interactive_chart', status: 'ready' });
      // IPOTESI: un grafico interattivo pubblicato espone i controlli che hanno superato i controlli (`controls`, contratto esistente).
      expect.soft(chart!.controls?.length ?? 0, key).toBeGreaterThan(0);
    }
    for (const key of Object.keys(ALLOWED_DIAGRAMS)) {
      await turn(projectId, sessionId, `Disegna ${key}`, diagramCase(key));
      const [diagram] = await settledArtifacts(projectId, `Diagramma ${key}`);
      expect.soft(diagram, key).toMatchObject({ type: 'diagram', status: 'ready' });
      expect.soft(diagram!.svg ?? '', key).toContain('<svg');
      expect.soft(diagram!.svg ?? '', key).not.toMatch(/<a[\s>]|<image[\s>]|xlink:href|<img[\s>]/);
    }
    for (const key of [...Object.keys(FORBIDDEN_CHARTS).map((name) => `chart:${name}`), ...Object.keys(FORBIDDEN_DIAGRAMS).map((name) => `diagram:${name}`)]) {
      const [kind, name] = key.split(':') as [string, string];
      await turn(projectId, sessionId, `Prova ${key}`, kind === 'chart' ? chartCase(name) : diagramCase(name));
      const [artifact] = await settledArtifacts(projectId, kind === 'chart' ? `Grafico ${name}` : `Diagramma ${name}`);
      // IPOTESI: un artefatto rifiutato si legge `fallback` con la nota (stato esistente dei ripieghi); la sorgente rifiutata non compare.
      expect.soft(artifact!.status, key).toBe('fallback');
      expect.soft(artifact!.svg, key).toBeUndefined();
      expect.soft(artifact!.source ?? '', key).not.toBe((allGeneratorOutputs[key] as { source: string }).source);
    }
    // The refused sources never reach snapshot or event history.
    const facts = JSON.stringify(await client.getProject(projectId)) + await history(projectId);
    for (const needle of ['random()', 'test(/a/', 'pie title Traffico', 'root((Replica))', 'Compito :a1']) expect(facts).not.toContain(needle);
  }, 2_400_000);

  it('il gate chiede un esito valido e attuale delle verifiche pertinenti, blocca se mancano o falliscono e non avvia nulla da solo', async () => {
    // Before any change: the summary role has a valid result for its current configuration.
    const summaryConfig = await configure('continuity_summary', 'summary-any');
    const firstSummary = JSON.parse(await environment.runCli(['models', 'verify', 'continuity_summary'])) as { verificationId: string };
    expect(await classified(firstSummary.verificationId)).toBe('suitable');
    await configure('roadmap_generator', 'roadmap-ok');
    const base = await revisions();
    expect(Object.keys(base)).toEqual(expect.arrayContaining(['tutor', 'reviewer', 'roadmap_generator', 'continuity_summary']));

    // No change to prompts or rules: nothing pertinent, even with roles never verified (roadmap, tutor).
    const unchanged = await gate(base);
    // IPOTESI: forma del rapporto (`status`, `roles`, `checks`) e uscita 0/≠0 come segnale che il merge è ammesso o impedito.
    expect(unchanged).toMatchObject({ exitedZero: true, report: { status: 'open', roles: [] } });
    // The gate keeps deterministic tests and the real-model suite apart; it never starts the latter.
    expect(unchanged.report.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'deterministic', runsModels: false }),
      expect.objectContaining({ kind: 'model_suite', launch: 'approval_or_cli', startedByGate: false }),
    ]));

    // A change to the prompts of two roles: only these two become pertinent, and the old result no longer satisfies the gate.
    await restart({ promptRevisions: { continuity_summary: 'continuity-t25-v2', roadmap_generator: 'roadmap-t25-v2' } });
    const changed = await revisions();
    expect(changed.continuity_summary).not.toBe(base.continuity_summary);
    expect(changed.roadmap_generator).not.toBe(base.roadmap_generator);
    expect(changed.tutor).toBe(base.tutor);
    // Spec: a new prompt version gives a new `modelConfigId` and makes the role to be verified.
    const summaryAfterChange = await configurationOf('continuity_summary');
    expect(summaryAfterChange.modelConfigId).not.toBe(summaryConfig);
    expect(summaryAfterChange).toMatchObject({ reverificationRequired: true });

    const requestsBefore = requests.length;
    const statusesBefore = (await client.listModelConfigurations()).map(({ role, verificationStatus }) => `${role}:${verificationStatus}`).sort();
    const blocked = await gate(base);
    expect(blocked.exitedZero).toBe(false);
    expect(blocked.report.status).toBe('blocked');
    expect(blocked.report.roles.map(({ role }) => role).sort()).toEqual(['continuity_summary', 'roadmap_generator']);
    // IPOTESI: nomi dei motivi `stale` (risultato vecchio), `missing`, `failed`, `satisfied`.
    expect(roleOf(blocked.report, 'continuity_summary')).toMatchObject({ requirement: 'stale', revision: changed.continuity_summary, modelConfigId: summaryAfterChange.modelConfigId });
    expect(roleOf(blocked.report, 'roadmap_generator')).toMatchObject({ requirement: 'missing', verificationId: null });
    // The gate starts nothing, uses no credential and enables no recurring consumption: no provider call, no verification, now or later.
    await delay(QUIET_MS);
    expect(requests.length).toBe(requestsBefore);
    expect((await client.listModelConfigurations()).map(({ role, verificationStatus }) => `${role}:${verificationStatus}`).sort()).toEqual(statusesBefore);
    // No general thresholds, benchmarks or automatic comparison between models.
    // IPOTESI: la parola chiave del rapporto, non solo il comportamento, è il modo di osservare «nessuna soglia, benchmark o confronto».
    expect(JSON.stringify(blocked.report)).not.toMatch(/threshold|soglia|benchmark|score|punteggio|ranking|candidat|compar/i);

    // The suite still starts only on approval or from the CLI.
    expect((await fetch(`${environment.baseUrl}/api/models/verify`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'continuity_summary' }) })).status).toBe(400);
    const cliSummary = JSON.parse(await environment.runCli(['models', 'verify', 'continuity_summary'])) as { verificationId: string };
    expect(await classified(cliSummary.verificationId)).toBe('suitable');
    const halfway = await gate(base);
    expect(halfway).toMatchObject({ exitedZero: false, report: { status: 'blocked' } });
    expect(roleOf(halfway.report, 'continuity_summary')).toMatchObject({ requirement: 'satisfied', verificationId: cliSummary.verificationId });
    expect(roleOf(halfway.report, 'roadmap_generator')).toMatchObject({ requirement: 'missing' });

    // A failed pertinent verification blocks.
    await configure('roadmap_generator', 'generator-plain');
    const plain = await client.verifyModel({ role: 'roadmap_generator', approved: true });
    expect(await classified(plain.verificationId)).toBe('unsuitable');
    const failed = await gate(base);
    expect(failed).toMatchObject({ exitedZero: false, report: { status: 'blocked' } });
    expect(roleOf(failed.report, 'roadmap_generator')).toMatchObject({ requirement: 'failed', verificationId: plain.verificationId });

    // Every pertinent verification valid for the current revision and configuration: the gate opens.
    await configure('roadmap_generator', 'roadmap-ok');
    const roadmap = await client.verifyModel({ role: 'roadmap_generator', approved: true });
    expect(await classified(roadmap.verificationId)).toBe('suitable');
    const open = await gate(base);
    expect(open).toMatchObject({ exitedZero: true, report: { status: 'open' } });
    // IPOTESI: l'esito «limitato» non è esercitato qui; il ticket non dice se basta al gate.
    expect(open.report.roles.map(({ requirement }) => requirement)).toEqual(['satisfied', 'satisfied']);

    // A result of another configuration does not count: a new model for the role blocks again.
    await configure('continuity_summary', 'summary-other');
    const otherConfiguration = await gate(base);
    expect(otherConfiguration.exitedZero).toBe(false);
    expect(roleOf(otherConfiguration.report, 'continuity_summary')?.requirement).toMatch(/^(missing|stale)$/);

    // A change to the loop rules makes the Tutor pertinent.
    await restart({ promptRevisions: { continuity_summary: 'continuity-t25-v2', roadmap_generator: 'roadmap-t25-v2' }, ruleRevision: 'rules-t25-v2' });
    const rules = await gate(base);
    expect(rules.exitedZero).toBe(false);
    expect(roleOf(rules.report, 'tutor')).toMatchObject({ requirement: 'missing' });
  }, 1_200_000);
});
