import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { notebookMarkdown, type ExampleView, type NotebookDocument, type WebResource } from '@mentat/contract';
import { buildExerciseView } from './assessment';
import { readConversation } from './tutor-conversation';

/**
 * F22: the categories of the personal export, each declared by the area that produces its data (`producer`). A category reads only the
 * account's own rows, through the account's projects or its account id, inside the export's read-only snapshot, and streams them a page
 * at a time. What is excluded stays out by construction, because no category selects it: secrets and credentials (password hash, login
 * tokens, provider and Git credentials, push subscription keys), the exercise pool never administered (`exercise_preparations`), the
 * telemetry copies and their pseudonyms (`content_telemetry_*`, `quality_*`), the repository copies (`repository_contents` of
 * snapshots, `repository_snapshot_files`), technical logs and model traces (`provider_attempts`, `worker_executions`), the Tutor's own
 * context summaries (`context_summaries`) and every other account. What the learner saw is exported as the app shows it (the exercise
 * view, the conversation view), so what the app withholds (a solution before the evaluation, a prediction's result before the choice) is
 * withheld here too.
 */

export interface DataExportContext {
  /** A connection inside the export's REPEATABLE READ, READ ONLY transaction. */
  readonly client: PoolClient;
  readonly accountId: string;
}

export interface DataExportFile {
  /** Path segments inside the archive (each one is made safe by the writer). */
  readonly path: readonly string[];
  readonly chunks: AsyncIterable<Buffer | string> | Iterable<Buffer | string>;
}

export interface DataExportCategory {
  readonly id: string;
  /** The area that produces and owns the data (spec and ticket that introduced it). */
  readonly producer: string;
  readonly file: string;
  readonly schemaVersion: string;
  readonly description: string;
  /** The fields of a record, documented in the README. */
  readonly fields: readonly (readonly [string, string])[];
  records(context: DataExportContext): AsyncIterable<unknown>;
  /** Further files of the category, beside its JSON (sessions in Markdown, original attachments). */
  files?(context: DataExportContext): AsyncIterable<DataExportFile>;
}

const PAGE = 200;

/** Rows of a query through a server-side cursor: one page in memory at a time. */
async function* rows<T>(client: PoolClient, sql: string, params: readonly unknown[]): AsyncIterable<T> {
  const cursor = `export_${randomUUID().replaceAll('-', '')}`;
  await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`, [...params]);
  try {
    for (;;) {
      const page = await client.query<T & object>(`FETCH ${PAGE} FROM ${cursor}`);
      for (const row of page.rows) yield row;
      if (page.rows.length < PAGE) return;
    }
  } finally {
    await client.query(`CLOSE ${cursor}`);
  }
}

/** Records built in SQL as `record jsonb`: dates come out as ISO strings and the shape is the one documented. */
function jsonRecords(sql: string): (context: DataExportContext) => AsyncIterable<unknown> {
  return async function* (context) {
    for await (const row of rows<{ record: unknown }>(context.client, sql, [context.accountId])) yield row.record;
  };
}

const ACCOUNT_PROJECTS = 'SELECT id FROM projects WHERE account_id = $1';

const category = (input: Omit<DataExportCategory, 'file' | 'schemaVersion'> & { readonly schemaVersion?: string }): DataExportCategory => ({
  ...input, file: `data/${input.id}.json`, schemaVersion: input.schemaVersion ?? '1',
});

/** Every entry of a session, as the app shows it to the learner (the conversation view, one page holding all of it). */
const WHOLE_SESSION = { limit: 2_147_483_646, includeLabFiles: true } as const;

type ShownEntry = { entryId: string; seq: number; author: string; text: string; interrupted?: boolean; example?: ExampleView; artifacts?: ShownArtifact[]; webResources?: WebResource[] } & Record<string, unknown>;
type ShownArtifact = {
  artifactId: string; type: string; status: string; semanticSummary?: string; svg?: string; note?: string;
  steps?: { text: string; artifacts?: ShownArtifact[] }[];
  alternatives?: string[]; criteria?: string[]; cells?: string[][];
  question?: string; options?: string[]; choice?: number; reveal?: { text: string; artifacts?: ShownArtifact[] };
} & Record<string, unknown>;

/**
 * Citations keep the file, the lines and the snapshot, never the quoted text (`content`): a copy of repository code stays out of the
 * archive (only URL and commit of a repository are exported).
 */
function withoutQuotedCode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutQuotedCode);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, key === 'citations' && Array.isArray(inner)
    ? inner.map((citation: unknown) => (citation && typeof citation === 'object' ? Object.fromEntries(Object.entries(citation).filter(([name]) => name !== 'content')) : citation))
    : withoutQuotedCode(inner)]));
}

/**
 * A session's conversation as the learner sees it in the app: the Tutor's visual contents come with it (steps, comparisons, predictions,
 * diagrams and charts). What the app keeps from the learner stays out the same way: the result of a prediction not yet answered and its
 * visuals, the drawing of a reported or broken artifact. Citations lose their quoted text. A chat that crossed nodes (ONECHAT) comes with
 * its sections: the node of each, from the sequence where it starts, and who moved the chat there.
 */
async function conversationEntries(client: PoolClient, projectId: string, sessionId: string): Promise<{ entries: ShownEntry[]; sections?: ChatSection[] }> {
  const conversation = await readConversation(client, projectId, sessionId, WHOLE_SESSION);
  return { entries: withoutQuotedCode(conversation.entries) as ShownEntry[], ...(conversation.sections ? { sections: conversation.sections as ChatSection[] } : {}) };
}

type ChatSection = { seq: number; nodeId: string; by?: 'learner' | 'tutor' };

/** Every artifact shown in the entries, nested ones (in a step, in a revealed result) included. */
function shownArtifacts(artifacts: readonly ShownArtifact[] | undefined): ShownArtifact[] {
  return (artifacts ?? []).flatMap((artifact) => [
    artifact, ...shownArtifacts(artifact.steps?.flatMap((step) => step.artifacts ?? [])), ...shownArtifacts(artifact.reveal?.artifacts),
  ]);
}

const ARTIFACT_LABELS: Record<string, string> = {
  steps: 'Spiegazione a passi', compare: 'Confronto', predict: 'Previsione', diagram: 'Diagramma', chart: 'Grafico', interactive_chart: 'Grafico interattivo',
  interactive: 'Simulazione', animation: 'Animazione',
  coding: 'Esercizio di codice',
};

/** An artifact in Markdown: its description, its content in words, and a link to its drawing beside the session file. */
function artifactMarkdown(artifact: ShownArtifact, sessionId: string): string {
  const label = ARTIFACT_LABELS[artifact.type] ?? artifact.type;
  const lines = [`**${label}** (\`${artifact.artifactId}\`)${artifact.status === 'ready' ? '' : ` — stato: ${artifact.status}`}`, ''];
  if (artifact.semanticSummary) lines.push(artifact.semanticSummary, '');
  if (artifact.svg) lines.push(`![${label}](${sessionId}/${artifact.artifactId}.svg)`, '');
  artifact.steps?.forEach((step, index) => {
    lines.push(`${index + 1}. ${step.text}`);
    for (const inner of step.artifacts ?? []) lines.push('', artifactMarkdown(inner, sessionId));
  });
  if (artifact.steps) lines.push('');
  if (artifact.alternatives && artifact.criteria && artifact.cells) {
    lines.push(`| | ${artifact.alternatives.join(' | ')} |`, `|---|${artifact.alternatives.map(() => '---|').join('')}`);
    artifact.criteria.forEach((criterion, index) => lines.push(`| ${criterion} | ${(artifact.cells![index] ?? []).join(' | ')} |`));
    lines.push('');
  }
  if (artifact.question) {
    lines.push(artifact.question, '', ...(artifact.options ?? []).map((option, index) => `${index + 1}. ${option}${artifact.choice === index + 1 ? ' — la tua scelta' : ''}`), '');
    if (artifact.reveal) {
      lines.push(`Risultato: ${artifact.reveal.text}`, '');
      for (const inner of artifact.reveal.artifacts ?? []) lines.push(artifactMarkdown(inner, sessionId));
    }
  }
  if (artifact.note) lines.push(`_${artifact.note}_`, '');
  return lines.join('\n');
}

/** The entry text already contains the worked case or situation. Append only the visible follow-up. */
function exampleMarkdown(example: ExampleView): string {
  if ('claim' in example) {
    const cases = `${example.claim}\n\n- A: ${example.caseA}\n- B: ${example.caseB}\n\n`;
    return example.phase === 'compared' ? cases + `Controesempio: ${example.counterexample}\n\n${example.rule}\n\n` : cases;
  }
  if ('decision' in example) {
    const challenge = `${example.facts}\n\n${example.decision}\n\n`;
    return example.phase === 'resolved' ? challenge + `${example.solution}\n\n${example.connection}\n\n${example.limit}\n\n` : challenge;
  }
  let text = `${example.variable}: ${example.completion.given}\n\n${example.completion.step}\n\n`;
  if (example.phase !== 'completion') text += `${example.completion.result}\n\n${example.variable}: ${example.independent.given}\n\n`;
  if (example.phase === 'review') text += `${example.independent.step}\n\n${example.independent.result}\n\n`;
  return text;
}

/**
 * A session as a Markdown conversation: messages and the Tutor's contents in their order, the Tutor and the learner named, with the time of
 * each turn; a chat that crossed nodes has a heading where each section after the first starts.
 */
async function* sessionMarkdown(client: PoolClient, session: { id: string; project_id: string; project_name: string; node_id: string | null; kind: string; started_at: string }, entries: readonly ShownEntry[], sections: readonly ChatSection[] = []): AsyncIterable<string> {
  yield `# Sessione ${session.id}\n\n- Progetto: ${session.project_name} (\`${session.project_id}\`)\n${session.node_id === null ? '' : `- Nodo: \`${session.node_id}\`\n`}${sections.length ? `- Nodi della chat: ${sections.map((section) => `\`${section.nodeId}\``).join(', ')}\n` : ''}- Tipo: ${session.kind === 'review' ? 'ripasso' : session.kind === 'preparation' ? 'preparazione' : 'studio'}\n- Iniziata: ${session.started_at}\n\n`;
  const times = new Map((await client.query<{ id: string; at: string | null }>(
    `SELECT e.id, to_char(t.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
     FROM tutor_entries e LEFT JOIN tutor_turns t ON t.id = e.turn_id WHERE e.session_id = $1 AND e.project_id = $2`, [session.id, session.project_id])).rows.map((row) => [row.id, row.at]));
  let page = sections[0] ? `## Nodo \`${sections[0].nodeId}\`\n\n` : '';
  let section = 1;
  for (const entry of entries) {
    for (; sections[section] && sections[section]!.seq < entry.seq; section++) {
      page += `## Nodo \`${sections[section]!.nodeId}\` — ${sections[section]!.by === 'tutor' ? 'aperto dal Tutor' : 'scelto da te'}\n\n`;
    }
    const at = times.get(entry.entryId);
    page += `## ${entry.author === 'learner' ? 'Tu' : 'Tutor'}${at ? ` — ${at}` : ''}\n\n${entry.text}${entry.interrupted ? '\n\n_(risposta interrotta)_' : ''}\n\n`;
    if (entry.example) page += exampleMarkdown(entry.example);
    for (const artifact of entry.artifacts ?? []) page += `${artifactMarkdown(artifact, session.id)}\n`;
    for (const resource of entry.webResources ?? []) page += `Dal web: ${resource.source} — <${resource.url}>\n\n`;
    if (page.length >= 64 * 1024) {
      yield page;
      page = '';
    }
  }
  for (; sections[section]; section++) page += `## Nodo \`${sections[section]!.nodeId}\` — ${sections[section]!.by === 'tutor' ? 'aperto dal Tutor' : 'scelto da te'}\n\n`;
  yield page;
}

/** The bytes of an attachment, read a slice at a time from the database: a large file is never whole in memory. */
async function* attachmentBytes(client: PoolClient, accountId: string, digest: string, byteSize: number): AsyncIterable<Buffer> {
  const slice = 256 * 1024;
  for (let offset = 0; offset < byteSize; offset += slice) {
    const part = (await client.query<{ part: Buffer | null }>(
      'SELECT substring(content FROM $3 FOR $4) AS part FROM repository_contents WHERE account_id = $1 AND digest = $2', [accountId, digest, offset + 1, slice],
    )).rows[0]?.part;
    if (!part || part.length === 0) return;
    yield part;
  }
}

const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const CATEGORIES: readonly DataExportCategory[] = [
  category({
    id: 'account', producer: 'fondamenta/account (F02)',
    description: 'Il tuo account: identificativo, email, nome utente, date di creazione e di verifica, anno di nascita, ruolo, vista tester, fuso orario, ed eventi di sicurezza (reset, cambi di password, chiusura degli accessi). Mai la password né i token di accesso.',
    fields: [['accountId', 'identificativo stabile'], ['email', 'indirizzo'], ['username', 'nome utente o null'], ['createdAt', 'creazione'], ['emailVerifiedAt', 'verifica dell\'email o null'], ['birthYear', 'anno di nascita o null'], ['role', 'learner o amministratore'], ['testerView', 'vista tester abilitata e attiva'], ['timeZone', 'fuso orario (nome IANA) del piano dei ripassi e dei promemoria, o null'], ['securityEvents', 'eventi di sicurezza con tipo e data']],
    records: jsonRecords(`SELECT jsonb_build_object(
        'accountId', a.id, 'email', a.email, 'username', a.username, 'createdAt', ${iso('a.created_at')},
        'emailVerifiedAt', ${iso('a.email_verified_at')}, 'birthYear', a.birth_year, 'role', CASE WHEN a.is_admin THEN 'administrator' ELSE 'learner' END,
        'testerView', jsonb_build_object('enabled', a.tester_view_enabled, 'active', a.tester_view_active), 'timeZone', a.time_zone,
        'securityEvents', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', s.event_type, 'occurredAt', ${iso('s.occurred_at')}) ORDER BY s.occurred_at)
          FROM account_security_events s WHERE s.account_id = a.id), '[]'::jsonb)) AS record
      FROM accounts a WHERE a.id = $1`),
  }),
  category({
    id: 'projects', producer: 'roadmap (R01, R14)',
    description: 'I tuoi progetti, anche archiviati: argomento, obiettivo, competenze confermate, stato (`active` o `archived`) e lo storico di archiviazioni e ripristini di progetto, nodi, fonti e allegati.',
    fields: [['projectId', 'identificativo'], ['topic', 'argomento'], ['goal', 'obiettivo dichiarato'], ['status', '`active` o `archived`'], ['performances', 'competenze confermate'], ['excludeFromOtherProjectsSearch', 'preferenza di ricerca'], ['webSearchProvider', 'motore autorizzato per la ricerca web o null'], ['webSearchTerms', 'parole pubbliche autorizzate per la ricerca web o null'], ['learnMentat', 'per il progetto «Impara Mentat»: se segue la versione installata; altrimenti null'], ['lifecycle', 'archiviazioni e ripristini con data'], ['createdAt', 'creazione']],
    records: jsonRecords(`SELECT jsonb_build_object(
        'projectId', p.id, 'topic', p.topic, 'goal', p.goal, 'createdAt', ${iso('p.created_at')}, 'updatedAt', ${iso('p.updated_at')},
        'learnMentat', (SELECT jsonb_build_object('followsInstalledVersion', m.follows_installed_version) FROM learn_mentat_projects m WHERE m.project_id = p.id),
        'status', CASE WHEN (SELECT l.transition FROM object_lifecycle_events l WHERE l.project_id = p.id AND l.object_type = 'project' AND l.object_id = p.id::text
                             ORDER BY l.transition_order DESC LIMIT 1) = 'archived' THEN 'archived' ELSE 'active' END,
        'performances', (SELECT s.confirmed FROM project_performance_selections s WHERE s.project_id = p.id),
        'excludeFromOtherProjectsSearch', p.exclude_from_other_projects_search,
        'webSearchProvider', (SELECT w.provider FROM project_web_search w WHERE w.project_id = p.id),
        'webSearchTerms', (SELECT w.public_terms FROM project_web_search w WHERE w.project_id = p.id),
        'lifecycle', COALESCE((SELECT jsonb_agg(jsonb_build_object('objectType', l.object_type, 'objectId', l.object_id, 'transition', l.transition, 'occurredAt', ${iso('l.occurred_at')})
          ORDER BY l.transition_order) FROM object_lifecycle_events l WHERE l.project_id = p.id), '[]'::jsonb)) AS record
      FROM projects p WHERE p.account_id = $1 ORDER BY p.created_at, p.id`),
  }),
  category({
    id: 'roadmap_revisions', producer: 'roadmap (R02, R05, R09)',
    description: 'La roadmap approvata di ogni progetto e ogni sua revisione: le modifiche della roadmap confermate con la richiesta, le operazioni, gli effetti, la roadmap precedente e quella risultante.',
    fields: [['projectId', 'progetto'], ['kind', '`current` (roadmap attuale) o `patch` (modifica della roadmap applicata)'], ['roadmap', 'nodi, obiettivi con revisione e enunciato, competenze'], ['request', 'la tua richiesta di modifica'], ['operations', 'operazioni della modifica'], ['effects', 'effetti sugli obiettivi (nuove revisioni)'], ['previousRoadmap', 'roadmap prima della modifica'], ['appliedAt', 'data']],
    records: jsonRecords(`SELECT record FROM (
        SELECT 0 AS position, r.project_id, NULL::timestamptz AS at, jsonb_build_object('projectId', r.project_id, 'kind', 'current', 'status', r.status,
          'approvedAt', ${iso('r.approved_at')}, 'roadmap', r.proposal, 'approvedPerformances', r.approved_performances) AS record
        FROM project_roadmaps r WHERE r.project_id IN (${ACCOUNT_PROJECTS})
        UNION ALL
        SELECT 1, x.project_id, x.applied_at, jsonb_build_object('projectId', x.project_id, 'kind', 'patch', 'version', x.version, 'request', x.request,
          'operations', x.operations, 'effects', x.effects, 'previousRoadmap', x.previous_roadmap, 'roadmap', x.preview,
          'appliedRoadmapVersion', x.applied_roadmap_version, 'requestedAt', ${iso('x.created_at')}, 'appliedAt', ${iso('x.applied_at')})
        FROM roadmap_patch_proposals x WHERE x.status = 'applied' AND x.project_id IN (${ACCOUNT_PROJECTS})
      ) revisions ORDER BY project_id, position, at`),
  }),
  category({
    id: 'sessions', producer: 'tutor (T01, T05, T06, T08, T10, T13)',
    description: 'Le tue sessioni di studio e di ripasso e la conversazione con il Tutor durante la preparazione del progetto. La conversazione è in `sessions/<projectId>/<sessionId>.md`, con i contenuti che il Tutor ti ha mostrato; i diagrammi e i grafici sono in `sessions/<projectId>/<sessionId>/<artifactId>.svg`; qui ci sono i dati di ogni sessione.',
    fields: [['sessionId', 'identificativo'], ['projectId', 'progetto'], ['nodeId', 'nodo della roadmap (null per la preparazione)'], ['kind', '`study`, `review` o `preparation`'], ['status', 'stato'], ['startedAt', 'inizio'], ['transcript', 'file Markdown della conversazione']],
    records: jsonRecords(`SELECT jsonb_build_object('sessionId', s.id, 'projectId', s.project_id, 'nodeId', s.node_id, 'kind', s.kind, 'status', s.status,
        'startedAt', ${iso('s.started_at')}, 'suspendedAt', ${iso('s.suspended_at')}, 'transcript', 'sessions/' || s.project_id || '/' || s.id || '.md') AS record
      FROM learning_sessions s JOIN projects p ON p.id = s.project_id WHERE p.account_id = $1 ORDER BY s.started_at, s.id`),
    async *files(context) {
      for await (const session of rows<{ id: string; project_id: string; project_name: string; node_id: string | null; kind: string; started_at: string }>(context.client,
        `SELECT s.id, s.project_id, p.topic AS project_name, s.node_id, s.kind, ${iso('s.started_at')} AS started_at
         FROM learning_sessions s JOIN projects p ON p.id = s.project_id WHERE p.account_id = $1 ORDER BY s.started_at, s.id`, [context.accountId])) {
        const { entries, sections } = await conversationEntries(context.client, session.project_id, session.id);
        yield { path: ['sessions', session.project_id, `${session.id}.md`], chunks: sessionMarkdown(context.client, session, entries, sections) };
        for (const artifact of shownArtifacts(entries.flatMap((entry) => entry.artifacts ?? []))) {
          if (artifact.svg) yield { path: ['sessions', session.project_id, session.id, `${artifact.artifactId}.svg`], chunks: [artifact.svg] };
        }
      }
    },
  }),
  category({
    id: 'conversations', producer: 'tutor (T01, T06, T08, T10, T13, T22)',
    description: 'Le conversazioni delle sessioni come le vedi nell\'app, in forma strutturata: ogni messaggio con autore e testo, e i contenuti del Tutor che vi sono mostrati (spiegazioni a passi, confronti, previsioni con la tua scelta e il risultato, diagrammi e grafici con descrizione e disegno SVG). Il risultato di una previsione a cui non hai ancora risposto non c\'è, come nell\'app; di un diagramma segnalato o non mostrato restano stato e descrizione.',
    fields: [['projectId', 'progetto'], ['sessionId', 'sessione'], ['entries', 'messaggi in ordine: `entryId`, `author`, `text`, `nodeId` (il nodo su cui è stato scritto, in una chat passata per più nodi), `webResources` (link esterni scelti per il messaggio), e in `artifacts` i contenuti mostrati con `artifactId` (lo stesso di `artifact_interactions`)'], ['sections', 'in una chat passata per più nodi, i cambi di nodo in ordine: `seq` da cui inizia la sezione, `nodeId`, `by` (`learner` o `tutor`, chi ha spostato la chat)']],
    async *records(context) {
      for await (const session of rows<{ id: string; project_id: string }>(context.client,
        'SELECT s.id, s.project_id FROM learning_sessions s JOIN projects p ON p.id = s.project_id WHERE p.account_id = $1 ORDER BY s.started_at, s.id', [context.accountId])) {
        yield { projectId: session.project_id, sessionId: session.id, ...await conversationEntries(context.client, session.project_id, session.id) };
      }
    },
  }),
  category({
    id: 'evidences', producer: 'esercizi (E05, E09, E11)',
    description: 'Gli esercizi che ti sono stati somministrati, ciascuno come lo vedi nell\'app: consegna, tua risposta, autovalutazione, chiarimenti chiesti, valutazione con criteri, soluzione dopo la valutazione, eventuale contestazione e risposta del Tutor. Gli esercizi preparati e mai somministrati non ci sono.',
    fields: [['exerciseId', 'identificativo'], ['projectId', 'progetto'], ['item', 'consegna'], ['answer', 'tua risposta'], ['selfAssessment', 'domanda assegnata nei progetti con stime del punteggio'],
      ['confidence', 'Con selfAssessment = confidence il numero è il punteggio previsto in percentuale. Senza selfAssessment è la probabilità di rispondere correttamente. skip indica una stima saltata, cannot_say una stima incerta, not_asked una stima non chiesta. Un campo assente non vale zero.'],
      ['difficulty', 'Difficoltà percepita o motivo della sua assenza. Con superseded la migrazione ha chiuso la domanda perché era già presente una previsione. reportedAt indica quando il sistema ha chiuso la domanda, non una scelta della persona.'], ['phase', 'stato'], ['evidence', 'esito e criteri'], ['solution', 'soluzione, dopo la valutazione'], ['clarifications', 'chiarimenti'], ['contestation', 'contestazione e risposta del Tutor']],
    async *records(context) {
      for await (const row of rows<{ id: string }>(context.client,
        'SELECT e.id FROM exercise_administrations e JOIN projects p ON p.id = e.project_id WHERE p.account_id = $1 AND e.account_id = $1 ORDER BY e.shown_at, e.id', [context.accountId])) {
        const view = await buildExerciseView(context.client, row.id);
        if (view) yield view;
      }
    },
  }),
  category({
    id: 'contestations', producer: 'esercizi (E16, I15)',
    description: 'Le tue contestazioni delle valutazioni: motivo, nota, data e stato della revisione umana.',
    fields: [['eventId', 'identificativo'], ['exerciseId', 'esercizio'], ['evidenceId', 'evidenza contestata'], ['reason', 'tuo motivo'], ['causeNote', 'nota sulla causa'], ['referenceStatus', 'stato'], ['contestedAt', 'data']],
    records: jsonRecords(`SELECT jsonb_build_object('eventId', c.event_id, 'projectId', c.project_id, 'exerciseId', c.exercise_id, 'evidenceId', c.evidence_id,
        'reason', c.reason, 'causeNote', c.cause_note, 'referenceStatus', c.reference_status, 'contestedAt', ${iso('c.contested_at')}) AS record
      FROM evidence_contestations c WHERE c.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY c.contested_at, c.event_id`),
  }),
  category({
    id: 'concessions', producer: 'engine/progresso (F03, F07)',
    description: 'Le concessioni storiche del tuo apprendimento (obiettivi iniziati, tentati, appresi, nodi appresi, accessi concessi), come registrate.',
    fields: [['projectId', 'progetto'], ['factType', 'tipo di concessione'], ['factKey', 'chiave (obiettivo, nodo)'], ['fact', 'il fatto registrato']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', c.project_id, 'factType', c.fact_type, 'factKey', c.fact_key, 'fact', c.fact) AS record
      FROM learning_concessions c WHERE c.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY c.project_id, c.fact_type, c.fact_key`),
  }),
  category({
    id: 'annotations', producer: 'esercizi/vista tester (E14)',
    description: 'Le tue annotazioni da tester: gli item che hai ritirato a mano, con la nota.',
    fields: [['projectId', 'progetto'], ['itemId', 'item'], ['note', 'tua nota'], ['targetId', 'obiettivo'], ['targetRevision', 'revisione'], ['level', 'livello'], ['retiredAt', 'data']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', r.project_id, 'itemId', r.item_id, 'note', r.note, 'targetId', r.target_id, 'targetRevision', r.target_revision,
        'level', r.level, 'retiredAt', ${iso('r.retired_at')}) AS record
      FROM exercise_item_retirements r WHERE r.reason = 'manual' AND r.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY r.retired_at, r.item_id`),
  }),
  category({
    id: 'review_plans', producer: 'review (V03, V04, V07, V09, V13)',
    description: 'Ogni versione dei tuoi piani di ripasso giornalieri, con budget, bisogni e motivo del ricalcolo, e per ciascuna le proposte per progetto (anche quelle superate da una versione successiva) e le sessioni che hai scelto: il ripasso del piano (`ordinary`), la sessione lampo (`quick`) e «Ripassa ancora» (`voluntary`, con il ripasso da cui prosegue).',
    fields: [['planId', 'piano'], ['planDay', 'giorno'], ['version', 'versione'], ['trigger', 'motivo del ricalcolo'], ['budgetSeconds', 'budget'], ['need', 'ripassi previsti'], ['reentryId', 'rientro che ha prodotto la versione, o null'], ['reviews', 'proposte e sessioni: `reviewId`, `projectId`, `mode` (`ordinary`, `quick` o `voluntary`), `status`, `plannedItems`, `estimatedSeconds`, `parentReviewId`, `sessionId`, date']],
    records: jsonRecords(`SELECT jsonb_build_object('planId', r.id, 'planDay', r.plan_day, 'version', r.version, 'timeZone', r.time_zone, 'budgetSeconds', r.budget_seconds,
        'availableSeconds', r.available_seconds, 'trigger', r.trigger, 'need', r.need, 'rulesVersion', r.rules_version, 'calculatedAt', ${iso('r.calculated_at')},
        'reentryId', r.reentry_id,
        'reviews', COALESCE((SELECT jsonb_agg(jsonb_build_object('reviewId', v.id, 'projectId', v.project_id, 'sessionId', v.session_id, 'mode', v.mode,
            'status', v.status, 'rank', v.rank, 'plannedItems', v.items, 'estimatedSeconds', v.estimated_seconds, 'version', v.version, 'position', v.position,
            'parentReviewId', v.parent_review_id, 'interruptedSessionId', v.interrupted_session_id, 'budgetExceeded', v.budget_exceeded, 'endReason', v.end_reason,
            'budgetSeconds', v.budget_seconds, 'startedAt', ${iso('v.started_at')}, 'completedAt', ${iso('v.completed_at')}) ORDER BY v.rank, v.started_at, v.id)
          FROM reviews v WHERE v.plan_id = r.id), '[]'::jsonb)) AS record
      FROM review_plans r WHERE r.account_id = $1 ORDER BY r.plan_day, r.version`),
  }),
  category({
    id: 'review_budgets', producer: 'review/budget (F14, V03)',
    description: 'Il tempo per il ripasso di ogni giorno e le sue prenotazioni per progetto.',
    fields: [['budgetDay', 'giorno'], ['budgetSeconds', 'budget'], ['reservedSeconds', 'tempo prenotato'], ['reservations', 'prenotazioni con progetto, secondi e data']],
    records: jsonRecords(`SELECT jsonb_build_object('budgetDay', b.budget_day, 'budgetSeconds', b.budget_seconds, 'reservedSeconds', b.reserved_seconds,
        'reservations', COALESCE((SELECT jsonb_agg(jsonb_build_object('projectId', x.project_id, 'seconds', x.seconds, 'reservedAt', ${iso('x.reserved_at')}) ORDER BY x.reserved_at, x.id)
          FROM review_budget_reservations x WHERE x.budget_id = b.id), '[]'::jsonb)) AS record
      FROM learner_review_budgets b WHERE b.account_id = $1 ORDER BY b.budget_day`),
  }),
  category({
    id: 'review_reentries', producer: 'review (V07, V09)',
    description: 'I tuoi rientri dopo una pausa: l\'attività di riferimento, il giorno del piano, i campioni chiesti e la distribuzione dei ripassi residui nei giorni seguenti.',
    fields: [['eventId', 'identificativo del rientro'], ['referenceProjectId', 'progetto di riferimento'], ['occurredAt', 'data'], ['planDay', 'giorno del piano'], ['samples', 'campioni chiesti a Esercizi'], ['distributions', 'ripassi distribuiti nei giorni seguenti, con le voci per obiettivo']],
    records: jsonRecords(`SELECT jsonb_build_object('eventId', r.id, 'referenceActivityId', r.reference_activity_id, 'referenceActivityAt', ${iso('r.reference_activity_at')},
        'referenceProjectId', r.reference_project_id, 'referenceNodeId', r.reference_node_id, 'occurredAt', ${iso('r.occurred_at')}, 'planId', r.plan_id, 'planDay', r.plan_day,
        'samples', COALESCE((SELECT jsonb_agg(jsonb_build_object('projectId', s.project_id, 'targetId', s.target_id, 'targetRevision', s.target_revision, 'level', s.level,
            'requestedAt', ${iso('s.requested_at')}) ORDER BY s.project_id, s.target_id) FROM review_reentry_preparations s WHERE s.reentry_id = r.id), '[]'::jsonb),
        'distributions', COALESCE((SELECT jsonb_agg((to_jsonb(d) - 'account_id' - 'facts_published_at') || jsonb_build_object('items',
            COALESCE((SELECT jsonb_agg(to_jsonb(i) - 'distribution_id' ORDER BY i.plan_day, i.rank) FROM review_reentry_distribution_items i WHERE i.distribution_id = d.id), '[]'::jsonb))
          ORDER BY d.version) FROM review_reentry_distributions d WHERE d.reentry_id = r.id), '[]'::jsonb)) AS record
      FROM review_reentries r WHERE r.account_id = $1 ORDER BY r.occurred_at, r.id`),
  }),
  category({
    id: 'memory_snapshots', producer: 'review/FSRS (V01, V02)',
    description: 'Lo storico della tua memoria per obiettivo (FSRS): ogni istantanea con l\'evento che l\'ha prodotta e la politica applicata (la sua configurazione completa è in `data/review_policies.json`).',
    fields: [['projectId', 'progetto'], ['eventId', 'evento che ha prodotto l\'istantanea'], ['eventSeq', 'posizione nello storico del progetto'], ['exerciseId', 'esercizio'], ['targetId', 'obiettivo'], ['targetRevision', 'revisione'], ['memory', 'stato FSRS'], ['policy', 'politica (versione, libreria, algoritmo, regola del richiamo)']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', m.project_id, 'eventId', m.event_id, 'eventSeq', m.event_seq, 'exerciseId', m.exercise_id,
        'targetId', m.target_id, 'targetRevision', m.target_revision, 'memory', m.memory, 'policy', m.policy - 'configuration', 'learning', m.learning) AS record
      FROM memory_snapshots m WHERE m.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY m.project_id, m.event_seq, m.target_id`),
  }),
  category({
    id: 'review_policies', producer: 'review/FSRS (V01, V02, V13)',
    description: 'Le politiche di pianificazione citate dalle tue istantanee di memoria, una volta ciascuna, con la configurazione completa (pesi, ritenzione desiderata, passi).',
    fields: [['schedulerPolicyVersion', 'versione della politica'], ['libraryVersion', 'versione della libreria FSRS'], ['algorithm', 'algoritmo'], ['recallRuleVersion', 'regola del richiamo'], ['configuration', 'configurazione completa, con `weights`']],
    records: jsonRecords(`SELECT DISTINCT m.policy AS record FROM memory_snapshots m WHERE m.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY m.policy`),
  }),
  category({
    id: 'elo_history', producer: 'esercizi/Elo (E02, E05, E16)',
    description: 'Lo storico Elo: per ogni esercizio somministrato la previsione e l\'aggiornamento, e i ricalcoli dopo un\'evidenza esclusa.',
    fields: [['exerciseId', 'esercizio'], ['prediction', 'previsione con `predictionId`'], ['update', 'aggiornamento'], ['recalculations', 'ricalcoli']],
    records: jsonRecords(`SELECT record FROM (
        SELECT e.shown_at AS at, jsonb_build_object('kind', 'administration', 'projectId', e.project_id, 'exerciseId', e.id, 'targetId', e.target_id,
          'targetRevision', e.target_revision, 'prediction', e.elo_prediction, 'update', e.elo_update) AS record
        FROM exercise_administrations e WHERE e.account_id = $1 AND e.project_id IN (${ACCOUNT_PROJECTS}) AND (e.elo_prediction IS NOT NULL OR e.elo_update IS NOT NULL)
        UNION ALL
        SELECT r.recalculated_at, jsonb_build_object('kind', 'recalculation', 'projectId', r.project_id, 'causedByEvidenceId', r.caused_by_evidence_id, 'eventId', r.event_id,
          'targetId', r.target_id, 'targetRevision', r.target_revision, 'level', r.level, 'reason', r.reason, 'state', r.state, 'updates', r.updates,
          'recalculatedAt', ${iso('r.recalculated_at')})
        FROM elo_recalculations r WHERE r.project_id IN (${ACCOUNT_PROJECTS})
      ) history ORDER BY at`),
  }),
  category({
    id: 'preferences', producer: 'review/promemoria (V04, V06, V08)',
    description: 'Le tue preferenze: promemoria (attivo, canale, ora locale nel fuso dell’account), durata preferita del ripasso, iscrizione alle notifiche push (solo se presente, mai le chiavi).',
    fields: [['reminders', 'promemoria'], ['reviewDurationMinutes', 'durata preferita del ripasso'], ['pushSubscribed', 'notifiche push attive']],
    records: jsonRecords(`SELECT jsonb_build_object(
        'reminders', (SELECT jsonb_build_object('enabled', r.enabled, 'channel', r.channel, 'localTime', r.local_time, 'updatedAt', ${iso('r.updated_at')})
          FROM learner_reminder_preferences r WHERE r.account_id = a.id),
        'reviewDurationMinutes', (SELECT d.duration_minutes FROM learner_review_preferences d WHERE d.account_id = a.id),
        'pushSubscribed', EXISTS (SELECT 1 FROM learner_push_subscriptions s WHERE s.account_id = a.id)) AS record
      FROM accounts a WHERE a.id = $1`),
  }),
  category({
    id: 'reminders', producer: 'review/promemoria (V06, V08, V10)',
    description: 'I promemoria che Mentat ti ha inviato o provato a inviare: giorno, canale, stato e data di invio. Il testo dei messaggi non è conservato.',
    fields: [['localDate', 'giorno locale'], ['channel', 'email o push'], ['status', 'stato'], ['scheduledAt', 'programmato'], ['sentAt', 'inviato']],
    records: jsonRecords(`SELECT jsonb_build_object('localDate', d.local_date, 'ordinal', d.ordinal, 'channel', d.channel, 'status', d.status,
        'scheduledAt', ${iso('d.scheduled_at')}, 'sentAt', ${iso('d.sent_at')}, 'failureCode', d.failure_code) AS record
      FROM reminder_deliveries d WHERE d.account_id = $1 ORDER BY d.local_date, d.ordinal`),
  }),
  category({
    id: 'return_plan', producer: 'review/piano «se… allora» (V10)',
    description: 'Il tuo piano «se… allora» per tornare a studiare, o la scelta «Non ora».',
    fields: [['decision', '`saved` o `declined`'], ['text', 'il piano'], ['presentedAt', 'quando è stato chiesto'], ['updatedAt', 'ultima modifica']],
    records: jsonRecords(`SELECT jsonb_build_object('decision', r.decision, 'text', r.plan_text, 'presentedAt', ${iso('r.presented_at')}, 'updatedAt', ${iso('r.updated_at')}) AS record
      FROM learner_return_plans r WHERE r.account_id = $1`),
  }),
  category({
    id: 'consents', producer: 'fondamenta/provider (F12)',
    description: 'Le informative sui provider che hai confermato, per ruolo, con la data.',
    fields: [['role', 'ruolo del modello'], ['disclosureId', 'versione dell\'informativa'], ['acknowledgedAt', 'data']],
    records: jsonRecords(`SELECT jsonb_build_object('role', d.role, 'disclosureId', d.disclosure_id, 'acknowledgedAt', ${iso('d.acknowledged_at')}) AS record
      FROM provider_disclosure_acknowledgements d WHERE d.account_id = $1 ORDER BY d.acknowledged_at, d.role`),
  }),
  category({
    id: 'telemetry_decisions', producer: 'telemetria (F15, I13)',
    description: 'Le decisioni sulla telemetria del tuo account (Qualità, Contenuti) nell\'ordine in cui sono state prese. Le copie inviate non sono incluse: si leggono in «Dati inviati».',
    fields: [['level', 'livello'], ['enabled', 'attivo'], ['authorAccountId', 'chi ha deciso, se sei tu; altrimenti null con `authoredBy`'], ['informationVersion', 'versione dell\'informativa'], ['decidedAt', 'data']],
    records: jsonRecords(`SELECT jsonb_build_object('decisionId', t.id, 'scope', t.scope, 'level', t.level, 'enabled', t.enabled,
        'authorAccountId', CASE WHEN t.author_account_id = $1 THEN t.author_account_id END,
        'authoredBy', CASE WHEN t.author_account_id = $1 THEN 'self' ELSE 'administrator' END,
        'informationVersion', t.information_version, 'decidedAt', ${iso('t.decided_at')}) AS record
      FROM telemetry_decisions t WHERE t.scope = 'account' AND t.account_id = $1 ORDER BY t.decision_order`),
  }),
  category({
    id: 'study_activity', producer: 'review/attività (V06, T16)',
    description: 'La tua attività di studio effettiva (risposte, chiarimenti, interazioni con il Tutor e con gli artefatti) e le riprese delle sessioni dopo un\'assenza.',
    fields: [['kind', '`activity` o `resumption`'], ['projectId', 'progetto'], ['data', 'attività con tipo, data e obiettivo'], ['sessionId', 'sessione ripresa'], ['suspendedAt', 'pausa'], ['resumedAt', 'ripresa']],
    records: jsonRecords(`SELECT record FROM (
        SELECT e.occurred_at AS at, jsonb_build_object('kind', 'activity', 'projectId', e.project_id, 'sessionId', e.session_id, 'eventId', e.event_id, 'data', e.data) AS record
        FROM project_events e WHERE e.event_type = 'study_activity_recorded' AND e.project_id IN (${ACCOUNT_PROJECTS})
        UNION ALL
        SELECT r.resumed_at, jsonb_build_object('kind', 'resumption', 'projectId', r.project_id, 'sessionId', r.session_id,
          'suspendedAt', ${iso('r.suspended_at')}, 'resumedAt', ${iso('r.resumed_at')})
        FROM tutor_resumptions r WHERE r.project_id IN (${ACCOUNT_PROJECTS})
      ) activity ORDER BY at`),
  }),
  category({
    id: 'artifact_interactions', producer: 'tutor/artefatti (T06, T20)',
    description: 'Le tue interazioni con gli artefatti del Tutor (passi raggiunti, previsioni scelte, controlli impostati, visualizzazioni). L\'artefatto di ogni interazione è nella conversazione in cui ti è stato mostrato (`data/conversations.json`, stesso `artifactId`); le versioni precedenti di un grafico aggiornato sono in `data/artifact_versions.json`.',
    fields: [['projectId', 'progetto'], ['artifactId', 'artefatto o grafico'], ['kind', 'tipo di interazione'], ['value', 'la scelta'], ['contentVersion', 'versione del contenuto del grafico'], ['createdAt', 'data']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', a.project_id, 'artifactId', COALESCE(a.artifact_id, a.chart_id), 'version', a.version, 'kind', a.kind, 'value', a.value,
        'contentVersion', a.content_version, 'sessionId', a.presentation_session_id, 'displayState', a.display_state, 'createdAt', ${iso('a.created_at')}) AS record
      FROM artifact_events a WHERE a.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY a.created_at, a.id`),
  }),
  category({
    id: 'coding_workspaces', producer: 'tutor/esercizi di codice',
    description: 'Gli esercizi di programmazione con i file iniziali e i test. Per ogni sessione trovi anche la tua ultima copia salvata, se presente. Per i file copiati dal repository trovi solo i percorsi, anche dopo modifiche o rinomine.',
    fields: [['projectId', 'progetto'], ['sessionId', 'sessione'], ['artifactId', 'esercizio'], ['plan', 'istruzioni, file iniziali e test'], ['draft', 'file e tappa salvati'], ['version', 'versione della copia'], ['updatedAt', 'ultimo salvataggio']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId',b.project_id,'sessionId',COALESCE(w.session_id,b.session_id),'artifactId',b.id,
       'plan',b.content,'draft',jsonb_set(w.draft, '{files}', (
         SELECT jsonb_agg(CASE WHEN f.item ? 'repositoryPath' THEN f.item - 'content' ELSE f.item END ORDER BY f.position)
         FROM jsonb_array_elements(w.draft->'files') WITH ORDINALITY AS f(item, position)
       )), 'version',COALESCE(w.version,0),'updatedAt',${iso('w.updated_at')}) AS record
       FROM tutor_blocks b LEFT JOIN coding_workspaces w ON w.block_id=b.id
       WHERE b.type='coding' AND b.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY b.project_id,b.id,w.session_id`),
  }),
  category({
    id: 'artifact_library', producer: 'tutor/libreria',
    description: 'Materiali scelti, versione, riferimenti ai progetti autorizzati, presentazioni e giudizi personali.',
    fields: [['projectId', 'progetto'], ['kind', 'tipo di informazione'], ['data', 'dati della scelta o del riuso']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId',project_id,'kind',kind,'data',data) AS record FROM (
        SELECT l.source_project_id AS project_id,'saved' AS kind,to_jsonb(l)-'account_id'-'source_project_id' AS data FROM artifact_library l
        UNION ALL SELECT b.project_id,'binding',to_jsonb(b)-'project_id'-'grant_id' FROM artifact_library_bindings b
        UNION ALL SELECT u.project_id,'presentation',to_jsonb(u)-'project_id' FROM artifact_library_uses u
        UNION ALL SELECT f.project_id,'feedback',to_jsonb(f)-'project_id' FROM artifact_library_feedback f
      ) entries WHERE project_id IN (${ACCOUNT_PROJECTS}) ORDER BY project_id,kind,data`),
  }),
  category({
    id: 'learning_paths', producer: 'percorsi condivisi',
    description: 'Edizioni inviate con materiali, autorizzazioni ed esito della revisione. Copie adottate e scelta di seguire il percorso.',
    fields: [['projectId', 'progetto'], ['kind', 'tipo di informazione'], ['data', 'edizione o materiali della copia']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId',project_id,'kind',kind,'data',data) AS record FROM (
        SELECT l.source_project_id AS project_id,'release' AS kind,to_jsonb(r)-'decided_by'-'source_sessions' AS data
          FROM path_releases r JOIN learning_paths l ON l.id=r.path_id
        UNION ALL SELECT c.project_id,'copy',to_jsonb(c)-'project_id' FROM path_copies c
      ) entries WHERE project_id IN (${ACCOUNT_PROJECTS}) ORDER BY project_id,kind,data`),
  }),
  category({
    id: 'study_coach', producer: 'studio/metodo di studio',
    description: 'Preferenze, riflessioni, strategie proposte, sicurezza dichiarata, allenamenti senza voto e collegamenti valutati. Gli allenamenti non conservano il testo delle tue risposte.',
    fields: [['projectId', 'progetto'], ['kind', 'tipo di informazione'], ['data', 'dati della scelta o della prova']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId',project_id,'kind',kind,'data',data) AS record FROM (
        SELECT p.project_id,'preferences' AS kind,to_jsonb(p)-'project_id' AS data FROM study_preferences p
        UNION ALL SELECT s.project_id,'reflection',to_jsonb(s)-'project_id' FROM study_check_ins s
        UNION ALL SELECT g.project_id,'guidance',to_jsonb(g)-'project_id' FROM study_guidance g
        UNION ALL SELECT a.project_id,'confidence',jsonb_build_object('exerciseId',a.id,'confidence',a.confidence) FROM exercise_administrations a WHERE a.confidence IS NOT NULL
        UNION ALL SELECT w.project_id,'waiting',to_jsonb(w)-'project_id'-'work_id' FROM waiting_practices w
        UNION ALL SELECT l.project_id,'link',jsonb_build_object('targetId',l.target_id,'targetRevision',l.target_revision,'criterion',l.criterion_id,
          'level',l.assessed_level,'probability',l.probability,'itemId',p.item_id,'evidenceId',c.evidence_id,'met',c.met) FROM study_target_links l
          JOIN exercise_preparations p ON p.work_id=l.work_id LEFT JOIN study_credits c ON (c.work_id,c.target_id)=(l.work_id,l.target_id)
      ) entries WHERE project_id IN (${ACCOUNT_PROJECTS}) ORDER BY project_id,kind,data`),
  }),
  category({
    id: 'artifact_versions', producer: 'tutor/grafici con dati (T22)',
    description: 'Le versioni precedenti dei grafici che hai aggiornato con «Aggiorna dati», come ti sono state mostrate: descrizione, disegno SVG e la sua sorgente, controlli e fonte dei dati. La versione attuale è nella conversazione (`data/conversations.json`). Di un grafico che hai segnalato o che non si è potuto mostrare, come nella conversazione, non ci sono versioni precedenti.',
    fields: [['artifactId', 'grafico'], ['projectId', 'progetto'], ['sessionId', 'sessione'], ['version', 'versione del contenuto'], ['semanticSummary', 'descrizione'], ['svg', 'disegno'], ['source', 'sorgente del disegno (Mermaid o specifica del grafico)'], ['controls', 'controlli'], ['sampledStates', 'stati provati dei controlli'], ['dataSource', 'fonte dei dati'], ['dataRetrievedAt', 'scaricati il'], ['replacedAt', 'sostituita il']],
    // A version of a visual in a prediction's result not yet revealed stays out, like the result itself; so do the versions of a
    // reported or broken chart, whose drawing and source the conversation no longer shows.
    records: jsonRecords(`SELECT jsonb_build_object('artifactId', v.artifact_id, 'projectId', s.project_id, 'sessionId', s.session_id, 'version', v.version,
        'semanticSummary', v.semantic_summary, 'svg', v.svg, 'source', v.source, 'controls', v.controls, 'sampledStates', v.sampled_states,
        'dataSource', v.data_source, 'dataRetrievedAt', ${iso('v.data_retrieved_at')}, 'replacedAt', ${iso('v.replaced_at')}) AS record
      FROM static_artifact_versions v JOIN static_artifacts s ON s.id = v.artifact_id
      WHERE s.project_id IN (${ACCOUNT_PROJECTS})
        AND NOT EXISTS (SELECT 1 FROM tutor_blocks b WHERE b.id = s.block_id AND b.type = 'predict'
          AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id = b.id AND x.kind = 'prediction_chosen'))
        AND NOT EXISTS (SELECT 1 FROM artifact_events o WHERE o.chart_id = s.id AND o.kind IN ('report', 'browser_failure'))
      ORDER BY s.project_id, v.artifact_id, v.version`),
  }),
  category({
    id: 'assessments', producer: 'roadmap/pretest e test-out (R09)',
    description: 'Il pretest proposto per ogni progetto (con la tua scelta) e i pretest e test-out svolti: tipo, nodo, stato, motivo della conclusione, punto di partenza proposto e scelto. Gli esercizi somministrati in ciascuno sono in `data/evidences.json` (`exerciseIds`).',
    fields: [['projectId', 'progetto'], ['pretestOffer', 'proposta del pretest: data, scelta (`start` o `skip`) e data della scelta, o null'], ['runs', 'pretest e test-out: `runId`, `kind` (`pretest` o `test_out`), `conceptId`, `status`, `startedAt`, `concludedAt`, `conclusionReason`, `proposal`, `selectedConceptId`, `selectedAt`, `exerciseIds`']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', p.id,
        'pretestOffer', (SELECT jsonb_build_object('offeredAt', ${iso('o.offered_at')}, 'choice', o.choice, 'chosenAt', ${iso('o.chosen_at')}) FROM project_pretest_offers o WHERE o.project_id = p.id),
        'runs', COALESCE((SELECT jsonb_agg(jsonb_build_object('runId', r.id, 'kind', r.kind, 'conceptId', r.concept_id, 'status', r.status,
            'startedAt', ${iso('r.started_at')}, 'concludedAt', ${iso('r.concluded_at')}, 'conclusionReason', r.conclusion_reason, 'proposal', r.proposal,
            'selectedConceptId', r.selected_concept_id, 'selectedAt', ${iso('r.selected_at')},
            'exerciseIds', COALESCE((SELECT jsonb_agg(x.id ORDER BY x.shown_at, x.id) FROM exercise_administrations x WHERE x.assessment_run_id = r.id AND x.account_id = $1), '[]'::jsonb))
          ORDER BY r.ordinal) FROM assessment_runs r WHERE r.project_id = p.id), '[]'::jsonb)) AS record
      FROM projects p WHERE p.account_id = $1
        AND (EXISTS (SELECT 1 FROM project_pretest_offers o WHERE o.project_id = p.id) OR EXISTS (SELECT 1 FROM assessment_runs r WHERE r.project_id = p.id))
      ORDER BY p.created_at, p.id`),
  }),
  category({
    id: 'target_reviews', producer: 'esercizi (E18)',
    description: 'Gli obiettivi segnati «da rivedere» dopo una contestazione accolta, con la catena delle evidenze che li ha prodotti.',
    fields: [['projectId', 'progetto'], ['targetId', 'obiettivo'], ['targetRevision', 'revisione'], ['level', 'livello'], ['chain', 'evidenze coinvolte'], ['markedAt', 'data']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', t.project_id, 'targetId', t.target_id, 'targetRevision', t.target_revision, 'level', t.level, 'chain', t.chain,
        'eventId', t.event_id, 'markedAt', ${iso('t.marked_at')}) AS record
      FROM target_reviews t WHERE t.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY t.marked_at`),
  }),
  category({
    id: 'repositories', producer: 'repository (G03, G05, G13)',
    description: 'I repository che hai collegato ai progetti: URL, riferimento e commit di ogni importazione e aggiornamento. Il codice non è incluso.',
    fields: [['projectId', 'progetto'], ['url', 'URL'], ['ref', 'riferimento'], ['commits', 'istantanee importate con commit'], ['imports', 'importazioni e aggiornamenti con stato e commit']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', s.project_id, 'sourceId', s.id, 'url', s.url, 'ref', s.ref, 'private', s.private, 'createdAt', ${iso('s.created_at')},
        'commits', COALESCE((SELECT jsonb_agg(jsonb_build_object('snapshotId', n.id, 'commit', n.commit_id, 'ref', n.ref, 'importedAt', ${iso('n.created_at')}) ORDER BY n.created_at)
          FROM repository_snapshots n WHERE n.source_id = s.id AND n.account_id = $1), '[]'::jsonb),
        'imports', COALESCE((SELECT jsonb_agg(jsonb_build_object('url', i.url, 'reference', i.reference, 'purpose', i.purpose, 'status', i.status,
            'previousCommit', i.previous_commit, 'newCommit', i.new_commit, 'acceptedAt', ${iso('i.accepted_at')}, 'completedAt', ${iso('i.completed_at')}) ORDER BY i.accepted_at)
          FROM repository_imports i WHERE i.project_id = s.project_id AND i.account_id = $1), '[]'::jsonb)) AS record
      FROM repository_sources s WHERE s.account_id = $1 AND s.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY s.created_at, s.id`),
  }),
  category({
    id: 'notebook', producer: 'notebook',
    description: 'Le fonti personali, le tue annotazioni e i collegamenti ai messaggi. In notebook/<projectId> trovi anche Appunti.md, se lo hai creato, e il testo delle fonti con le immagini incorporate.',
    fields: [['projectId', 'progetto'], ['sourceId', 'fonte'], ['version', 'versione'], ['title', 'titolo'], ['format', 'formato'], ['url', 'indirizzo originario'], ['marks', 'segni e note'], ['links', 'passaggi e messaggi']],
    records: jsonRecords(`SELECT jsonb_build_object('projectId', s.project_id, 'sourceId', s.id, 'version', s.version,
        'title', s.title, 'format', s.format, 'url', s.url,
        'marks', COALESCE((SELECT jsonb_agg(to_jsonb(m) - 'note_terms' ORDER BY m.from_offset) FROM notebook_marks m WHERE m.source_id = s.id), '[]'::jsonb),
        'links', COALESCE((SELECT jsonb_agg(to_jsonb(l) || jsonb_build_object('entryId', e.id, 'sessionId', e.session_id) ORDER BY e.seq)
          FROM notebook_links l JOIN tutor_entries e ON e.id = l.entry_id OR (e.turn_id = l.turn_id AND e.author = 'tutor' AND NOT e.interrupted)
          WHERE l.source_id = s.id AND e.project_id = s.project_id AND e.delivery_status = 'delivered'), '[]'::jsonb)) AS record
      FROM notebook_sources s WHERE s.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY s.created_at, s.id`),
    async *files(context) {
      for await (const source of rows<{ project_id: string; id: string; format: string }>(context.client,
        `SELECT project_id, id, format FROM notebook_sources WHERE project_id IN (${ACCOUNT_PROJECTS}) ORDER BY created_at, id`, [context.accountId])) {
        const { rows: [document] } = await context.client.query<Pick<NotebookDocument, 'text' | 'images' | 'format'>>(
          'SELECT body AS text, images, format FROM notebook_sources WHERE id = $1 AND project_id = $2', [source.id, source.project_id]);
        const file = source.format === 'appunti' ? 'Appunti.md' : `${source.id}.md`;
        if (document) yield { path: ['notebook', source.project_id, file], chunks: [notebookMarkdown(document)] };
      }
    },
  }),
  category({
    id: 'attachments', producer: 'tutor/allegati (G13, G16)',
    description: 'Gli allegati che hai inviato: nome, stato (attivo, archiviato, cancellato) e date. Gli originali ancora presenti, anche archiviati, sono in `attachments/<projectId>/<attachmentId>/<nome originale>`; di quelli cancellati resta solo questa voce.',
    fields: [['attachmentId', 'identificativo'], ['projectId', 'progetto'], ['name', 'nome originale'], ['status', '`active`, `archived` o `deleted`'], ['byteSize', 'dimensione'], ['sentAt', 'invio'], ['archivedAt', 'archiviazione'], ['deletedAt', 'cancellazione'], ['file', 'percorso nell\'archivio o null']],
    records: jsonRecords(`SELECT jsonb_build_object('attachmentId', a.id, 'projectId', a.project_id, 'messageEntryId', a.message_entry_id, 'name', a.name, 'status', a.status,
        'byteSize', a.byte_size, 'sentAt', ${iso('a.sent_at')}, 'archivedAt', ${iso('a.archived_at')}, 'deletedAt', ${iso('a.deleted_at')},
        'file', CASE WHEN a.status <> 'deleted' THEN 'attachments/' || a.project_id || '/' || a.id || '/' END) AS record
      FROM project_attachments a WHERE a.account_id = $1 AND a.project_id IN (${ACCOUNT_PROJECTS}) ORDER BY a.sent_at, a.position`),
    async *files(context) {
      for await (const attachment of rows<{ id: string; project_id: string; name: string; digest: string; byte_size: number }>(context.client,
        `SELECT a.id, a.project_id, a.name, a.digest, a.byte_size FROM project_attachments a
         WHERE a.account_id = $1 AND a.status IN ('active', 'archived') AND a.digest IS NOT NULL AND a.project_id IN (${ACCOUNT_PROJECTS})
         ORDER BY a.sent_at, a.position`, [context.accountId])) {
        yield { path: ['attachments', attachment.project_id, attachment.id, attachment.name], chunks: attachmentBytes(context.client, context.accountId, attachment.digest, attachment.byte_size) };
      }
    },
  }),
];

/** Every category of the export, in the order the archive writes them. */
export function dataExportCategories(): readonly DataExportCategory[] {
  return CATEGORIES;
}
