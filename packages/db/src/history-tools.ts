import type { Pool, PoolClient } from 'pg';
import { attachmentPlaceholder, historyExcerpt, searchTerms, summaryProse, type SummaryAttachment } from '@mentat/engine';
import { readEntryAttachments } from './context-summaries';
import { attachmentMention, foreignAttachment, foreignSource, HISTORY_TOOL_TEXTS, invalidDate, OUTCOME_LABELS, sourceKind } from './model-read-texts';

type Queryable = Pool | PoolClient;

/**
 * The Tutor's history tools (`list_sessions`, `search_history`, `read_history`): read-only views of the conversation log of the
 * learner's own projects. They answer with what the model already sees in a conversation context: delivered entries that were not
 * interrupted, the outcome the learner was shown for an exercise and the attachments by placeholder. They never carry a solution,
 * a reserved criterion, an interface-only or statistics entry, or the content of an attachment or source. A project the learner
 * excluded from the search of other projects, or archived, cannot be reached from another project, by scope or by ID.
 */
export interface HistoryLimits {
  readonly listSessionsDefault: number;
  readonly listSessionsMax: number;
  readonly searchDefault: number;
  readonly searchMax: number;
  readonly excerptCharacters: number;
  readonly readDefault: number;
  readonly readMax: number;
}

export interface HistoryCaller { readonly accountId: string; readonly projectId: string; readonly sessionId?: string; readonly limits: HistoryLimits }

export interface HistoryError { readonly error: string }

interface ProjectRef { readonly id: string; readonly topic: string }

const NOT_ARCHIVED = `COALESCE((SELECT transition FROM object_lifecycle_events WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
  ORDER BY transition_order DESC LIMIT 1), 'restored') <> 'archived'`;
const VISIBLE_ENTRY = `e.delivery_status = 'delivered' AND NOT e.interrupted AND e.teach_back IS NULL`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNAVAILABLE_SESSION: HistoryError = { error: HISTORY_TOOL_TEXTS.unavailableSession };

/** The projects a scope reaches: the current one always, the others of the same account only when neither archived nor excluded. */
async function reachableProjects(client: Queryable, caller: HistoryCaller, scope: string | undefined): Promise<ProjectRef[] | HistoryError> {
  const requested = (scope ?? 'project').toLowerCase();
  if (requested !== 'project' && requested !== 'all' && !UUID.test(requested)) return { error: HISTORY_TOOL_TEXTS.invalidScope };
  const result = await client.query<ProjectRef>(
    `SELECT p.id, p.topic FROM projects p
     WHERE p.account_id = $1 AND ($2 = 'all' OR p.id::text = CASE WHEN $2 = 'project' THEN $3 ELSE $2 END)
       AND (p.id = $4 OR (NOT p.exclude_from_other_projects_search AND ${NOT_ARCHIVED}))
     ORDER BY (p.id = $4) DESC, p.created_at, p.id`,
    [caller.accountId, requested, caller.projectId, caller.projectId],
  );
  if (UUID.test(requested) && result.rows.length === 0) return { error: HISTORY_TOOL_TEXTS.unavailableProject };
  return result.rows;
}

const isError = (value: ProjectRef[] | HistoryError): value is HistoryError => !Array.isArray(value);

const clamp = (requested: number | undefined, fallback: number, ceiling: number): number => Math.min(Math.max(requested ?? fallback, 1), ceiling);

/** A date filter: a plain day starts at 00:00 UTC, and as an upper bound it includes the whole day. */
function dayBound(value: string | undefined, upper: boolean): Date | null | HistoryError {
  if (value === undefined) return null;
  const date = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value);
  if (Number.isNaN(date.getTime())) return { error: invalidDate(value) };
  if (upper && value.length === 10) date.setUTCDate(date.getUTCDate() + 1);
  return date;
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

/** A study session, a review, or the conversation written while the project was in preparation (TUTORPREP), the only one with no node. */
type SessionKind = 'study' | 'review' | 'preparation';

export interface ListedSession {
  readonly sessionId: string;
  readonly projectId: string;
  readonly project: string;
  /** Null for the conversation of the preparation (`kind: 'preparation'`, TUTORPREP): it has no node. For a chat that moved, its node now. */
  readonly nodeId: string | null;
  /** ONECHAT: the nodes a study chat crossed, in order; absent while it stayed on one node. */
  readonly nodes?: readonly string[];
  readonly kind: SessionKind;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly active: boolean;
  readonly messages: number;
  readonly recap: string | null;
}

/** The learner's recent sessions, newest first, with the continuity recap of each. */
export async function listSessions(client: Queryable, caller: HistoryCaller, input: { scope?: string; limit?: number }): Promise<{ sessions: ListedSession[] } | HistoryError> {
  const projects = await reachableProjects(client, caller, input.scope);
  if (isError(projects)) return projects;
  const limit = clamp(input.limit, caller.limits.listSessionsDefault, caller.limits.listSessionsMax);
  const rows = await client.query<{ id: string; project_id: string; topic: string; node_id: string | null; kind: SessionKind; status: string; started_at: Date; suspended_at: Date | null; messages: string; recap: string | null; nodes: string[] | null }>(
    `SELECT s.id, s.project_id, p.topic, s.node_id, s.kind, s.status, s.started_at, s.suspended_at,
            (SELECT count(*) FROM tutor_study_entries e WHERE e.session_id = s.id AND ${VISIBLE_ENTRY}) AS messages,
            (SELECT array_agg(c.previous_node_id ORDER BY c.seq) || array_agg(c.node_id ORDER BY c.seq) FROM tutor_node_changes c WHERE c.session_id = s.id) AS nodes,
            (SELECT c.text FROM context_summaries c
             WHERE c.session_id = s.id AND c.kind = 'continuity' AND c.invalidated_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM unnest(c.attachment_ids) dependency WHERE NOT EXISTS (SELECT 1 FROM project_attachments a WHERE a.id = dependency AND a.status = 'active'))
             ORDER BY c.covered_seq DESC, c.created_at DESC LIMIT 1) AS recap
     FROM learning_sessions s JOIN projects p ON p.id = s.project_id
     WHERE s.project_id = ANY($1::uuid[])
     ORDER BY s.started_at DESC, (s.status = 'active') DESC, s.id LIMIT $2`,
    [projects.map((project) => project.id), limit],
  );
  return {
    sessions: rows.rows.map((row) => ({
      sessionId: row.id, projectId: row.project_id, project: row.topic, nodeId: row.node_id, ...(row.nodes ? { nodes: [row.nodes[0]!, ...row.nodes.slice(row.nodes.length / 2)] } : {}),
      kind: row.kind, startedAt: row.started_at.toISOString(), endedAt: iso(row.suspended_at),
      active: row.status === 'active', messages: Number(row.messages), recap: row.recap === null ? null : summaryProse(row.recap),
    })),
  };
}

export interface SearchHit {
  readonly entryId: string;
  readonly seq: number;
  readonly projectId: string;
  readonly project: string;
  readonly sessionId: string;
  readonly nodeId: string | null;
  readonly kind: SessionKind;
  readonly at: string | null;
  readonly author: 'learner' | 'tutor';
  readonly excerpt: string;
}

/** Postgres full-text search (Italian) over the delivered messages, by relevance, then recency. */
export async function searchHistory(client: Queryable, caller: HistoryCaller, input: { query: string; scope?: string; from?: string; to?: string; limit?: number }): Promise<{ results: SearchHit[] } | HistoryError> {
  const projects = await reachableProjects(client, caller, input.scope);
  if (isError(projects)) return projects;
  const from = dayBound(input.from, false);
  if (from && 'error' in from) return from;
  const to = dayBound(input.to, true);
  if (to && 'error' in to) return to;
  const limit = clamp(input.limit, caller.limits.searchDefault, caller.limits.searchMax);
  const rows = await client.query<{ id: string; seq: number; author: 'learner' | 'tutor'; text: string; session_id: string; project_id: string; node_id: string | null; kind: SessionKind; topic: string; at: Date | null }>(
    `SELECT e.id, e.seq, e.author, e.text, e.session_id, e.project_id, COALESCE(e.node_id, s.node_id) AS node_id, s.kind, p.topic, ev.occurred_at AS at
     FROM tutor_study_entries e
     JOIN learning_sessions s ON s.id = e.session_id
     JOIN projects p ON p.id = e.project_id
     LEFT JOIN project_events ev ON ev.project_id = e.project_id AND ev.seq = e.seq
     CROSS JOIN (SELECT websearch_to_tsquery('italian', $2) AS query) q
     WHERE e.project_id = ANY($1::uuid[]) AND ${VISIBLE_ENTRY} AND to_tsvector('italian', e.text) @@ q.query
       AND ($3::timestamptz IS NULL OR ev.occurred_at >= $3) AND ($4::timestamptz IS NULL OR ev.occurred_at < $4)
     ORDER BY ts_rank(to_tsvector('italian', e.text), q.query) DESC, ev.occurred_at DESC NULLS LAST, e.seq DESC
     LIMIT $5`,
    [projects.map((project) => project.id), input.query, from, to, limit],
  );
  const terms = searchTerms(input.query);
  return {
    results: rows.rows.map((row) => ({
      entryId: row.id, seq: Number(row.seq), projectId: row.project_id, project: row.topic, sessionId: row.session_id, nodeId: row.node_id, kind: row.kind,
      at: iso(row.at), author: row.author, excerpt: historyExcerpt(row.text, terms, caller.limits.excerptCharacters),
    })),
  };
}

export interface HistoryItem {
  readonly kind: 'message' | 'outcome';
  readonly seq: number;
  readonly at: string | null;
  readonly [field: string]: unknown;
}

export interface HistoryRead {
  readonly session: { readonly sessionId: string; readonly projectId: string; readonly project: string; readonly nodeId: string | null; readonly kind: SessionKind; readonly startedAt: string; readonly endedAt: string | null };
  readonly items: HistoryItem[];
  /** Pass as `before` to read the entries preceding these; absent when these start the session. */
  readonly earlier?: number;
  /** Pass as `after` to read the entries following these; absent when these end the session. */
  readonly later?: number;
}

/**
 * Reads the log of a session: the latest `limit` entries, or those just before (`before`) or after (`after`) the sequence of an
 * entry. Within the current project attachments keep their name (or their archived/deleted placeholder) and sources their path;
 * in another project both are placeholders naming the project and the node.
 */
export async function readHistory(client: Queryable, caller: HistoryCaller, input: { sessionId: string; before?: number; after?: number; limit?: number }): Promise<HistoryRead | HistoryError> {
  if (!UUID.test(input.sessionId)) return UNAVAILABLE_SESSION;
  const session = await client.query<{ id: string; project_id: string; topic: string; node_id: string | null; kind: SessionKind; started_at: Date; suspended_at: Date | null }>(
    `SELECT s.id, s.project_id, p.topic, s.node_id, s.kind, s.started_at, s.suspended_at
     FROM learning_sessions s JOIN projects p ON p.id = s.project_id
     WHERE s.id = $1 AND p.account_id = $2 AND (p.id = $3 OR (NOT p.exclude_from_other_projects_search AND ${NOT_ARCHIVED}))`,
    [input.sessionId, caller.accountId, caller.projectId],
  );
  const found = session.rows[0];
  if (!found) return UNAVAILABLE_SESSION;
  const own = found.project_id === caller.projectId;
  const limit = clamp(input.limit, caller.limits.readDefault, caller.limits.readMax);
  const backwards = input.after === undefined;
  // One ordered log of messages and outcomes: the limit and the cursors apply to it as a whole, so an outcome is never between two pages.
  const log = `SELECT * FROM (
       SELECT 'message' AS kind, e.seq, e.id, e.author, e.text, e.action, e.turn_id, e.reply_to_entry_id, ev.occurred_at AS at, NULL::text AS target_id, NULL::int AS level, NULL::text AS outcome, NULL::boolean AS dont_know, e.node_id
       FROM tutor_study_entries e LEFT JOIN project_events ev ON ev.project_id = e.project_id AND ev.seq = e.seq
       WHERE e.session_id = $1 AND ${VISIBLE_ENTRY}
       UNION ALL
       SELECT 'outcome', ev.seq, a.id, NULL, NULL, NULL, NULL, NULL, a.answered_at, a.target_id::text, (a.item->>'level')::int, x.outcome::text, (a.answer->>'kind' = 'dont_know'), NULL
       FROM exercise_administrations a
       JOIN exercise_evidences x ON x.exercise_id = a.id
       JOIN project_events ev ON ev.event_id = a.answer_event_id
       WHERE a.session_id = $1 AND a.evaluation_status = 'evaluated'
     ) stream`;
  const page = await client.query<{ kind: 'message' | 'outcome'; id: string; seq: number; author: 'learner' | 'tutor' | null; text: string | null; action: string | null; turn_id: string | null; reply_to_entry_id: string | null; at: Date | null;
    target_id: string | null; level: number | null; outcome: string | null; dont_know: boolean | null; node_id: string | null }>(
    `SELECT * FROM (
       SELECT * FROM (${log}) log WHERE ($2::int IS NULL OR seq < $2) AND ($3::int IS NULL OR seq > $3)
       ORDER BY CASE WHEN $4 THEN seq END DESC, seq ASC LIMIT $5
     ) page ORDER BY seq`,
    [found.id, input.before ?? null, input.after ?? null, backwards, limit + 1],
  );
  const more = page.rows.length > limit;
  // One extra row says whether another page exists; it is dropped from the end the reader is moving away from.
  const rows = more ? (backwards ? page.rows.slice(1) : page.rows.slice(0, limit)) : page.rows;
  const messages = rows.filter((row) => row.kind === 'message');
  const messageIds = messages.map((row) => row.id);
  const attachments = await readEntryAttachments(client, messageIds);
  const predictions = new Map<string, { question: string; choice: string; result: string; previouslyRevealed?: true }>();
  if (own && caller.sessionId === found.id && messages.length) {
    const confirmed = await client.query<{ entry_id: string; question: string; choice: string; result: string; previously_revealed: boolean }>(
      `SELECT m.id AS entry_id, b.content->>'question' AS question,
              b.content->'options'->>((c.value->>'choice')::int - 1) AS choice, b.content#>>'{reveal,text}' AS result,
              EXISTS (SELECT 1 FROM artifact_events prior WHERE prior.artifact_id=b.id AND prior.kind='prediction_chosen'
                      AND prior.version<c.version) AS previously_revealed
       FROM tutor_entries m LEFT JOIN tutor_artifact_reuses r ON r.entry_id=m.id
       JOIN tutor_blocks b ON (b.entry_id=m.id OR b.id=r.block_id) AND b.type='predict'
       JOIN artifact_events c ON c.artifact_id=b.id AND c.kind='prediction_chosen' AND c.presentation_session_id=m.session_id
       WHERE m.id=ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind='report')`,
      [messageIds]);
    for (const { entry_id, question, choice, result, previously_revealed } of confirmed.rows) {
      predictions.set(entry_id, { question, choice, result, ...(previously_revealed ? { previouslyRevealed: true } : {}) });
    }
  }
  const turns = messages.some((row) => row.turn_id) ? await client.query<{ id: string; read_sources: string[] }>(
    'SELECT id, read_sources FROM tutor_turns WHERE id = ANY($1::uuid[])', [messages.flatMap((row) => (row.turn_id ? [row.turn_id] : []))]) : { rows: [] };
  const reads = new Map(turns.rows.map((turn) => [turn.id, turn.read_sources.filter((label) => !label.startsWith('plugin:'))]));
  const placeholder = (attachment: SummaryAttachment): string => attachmentPlaceholder(attachment) ?? attachmentMention(attachment.name);
  const items: HistoryItem[] = rows.map((row) => {
    if (row.kind === 'outcome') return { kind: 'outcome', seq: Number(row.seq), at: iso(row.at), targetId: row.target_id, level: row.level, result: row.dont_know ? HISTORY_TOOL_TEXTS.dontKnow : OUTCOME_LABELS[row.outcome ?? ''] ?? row.outcome };
    const sent = attachments.get(row.id) ?? [];
    const prediction = predictions.get(row.id);
    const sources = row.turn_id && row.author === 'tutor' ? reads.get(row.turn_id) ?? [] : [];
    // ONECHAT: a message is of the node it was written on (a chat crosses nodes); one stored without a node (a review turn before the
    // migration) has no `nodeId`, the session's node stays on the envelope.
    const nodeId = row.node_id ?? found.node_id;
    const foreignReads = sources.flatMap((source) => { const kind = sourceKind(source); return kind ? [foreignSource(found.topic, nodeId, kind)] : []; });
    return {
      kind: 'message', seq: Number(row.seq), at: iso(row.at), entryId: row.id, author: row.author, text: row.text,
      ...(row.node_id ? { nodeId: row.node_id } : {}),
      ...(row.action ? { action: row.action } : {}),
      ...(prediction ? { prediction } : {}),
      ...(row.reply_to_entry_id ? { replyTo: row.reply_to_entry_id } : {}),
      ...(sent.length ? { attachments: own ? sent.map(placeholder) : sent.map(() => foreignAttachment(found.topic, nodeId)) } : {}),
      ...(own ? (sources.length ? { sourcesRead: sources } : {}) : (foreignReads.length ? { sourcesRead: [...new Set(foreignReads)] } : {})),
    };
  });
  const first = rows[0];
  const last = rows.at(-1);
  const hasEarlier = backwards ? more : (first ? (await client.query(`SELECT 1 FROM (${log}) log WHERE seq < $2 LIMIT 1`, [found.id, first.seq])).rowCount === 1 : false);
  const hasLater = !backwards ? more : (last ? (await client.query(`SELECT 1 FROM (${log}) log WHERE seq > $2 LIMIT 1`, [found.id, last.seq])).rowCount === 1 : false);
  return {
    session: { sessionId: found.id, projectId: found.project_id, project: found.topic, nodeId: found.node_id, kind: found.kind, startedAt: found.started_at.toISOString(), endedAt: iso(found.suspended_at) },
    items,
    ...(first && hasEarlier ? { earlier: Number(first.seq) } : {}),
    ...(last && hasLater ? { later: Number(last.seq) } : {}),
  };
}

export interface PretestQuestion {
  readonly exerciseId: string;
  readonly answeredAt: string;
  readonly targetId: string;
  readonly item: unknown;
  readonly answer: unknown;
  readonly outcome: string;
  readonly criteria: unknown;
  readonly detail: unknown;
}

/**
 * The evaluated, uncontested questions of this project's pretests, oldest first: item, answer and outcome as the learner saw them once evaluated
 * (criteria and the reviewer's detail too). A pretest has no session and may span several nodes, so neither the session log nor a node read
 * shows all of it. A question still open or being evaluated is left out: its solution must not reach the conversation before its outcome.
 */
export async function readPretest(client: Queryable, caller: HistoryCaller): Promise<{ questions: PretestQuestion[] }> {
  const rows = await client.query<{ id: string; answered_at: Date; target_id: string; item: unknown; answer: unknown; outcome: string; criteria: unknown; detail: unknown }>(
    `SELECT a.id, a.answered_at, a.target_id, a.item, a.answer, x.outcome, x.criteria, x.detail
     FROM exercise_administrations a
     JOIN assessment_runs r ON r.id = a.assessment_run_id AND r.kind = 'pretest'
     JOIN LATERAL (SELECT id, outcome, criteria, detail FROM exercise_evidences WHERE exercise_id = a.id ORDER BY created_at DESC LIMIT 1) x ON true
     WHERE a.project_id = $1 AND a.account_id = $2 AND a.evaluation_status = 'evaluated'
       AND NOT EXISTS (SELECT 1 FROM evidence_contestations c WHERE c.evidence_id = x.id)
     ORDER BY r.ordinal, a.answered_at, a.id`,
    [caller.projectId, caller.accountId],
  );
  return {
    questions: rows.rows.map((row) => ({
      exerciseId: row.id, answeredAt: row.answered_at.toISOString(), targetId: row.target_id, item: row.item, answer: row.answer,
      outcome: row.outcome, criteria: row.criteria, detail: row.detail,
    })),
  };
}

/**
 * What a history call shows the learner while the Tutor reads: «il progetto "X"», «la sessione del 3 novembre», «lo storico».
 * A session the reading cannot reach (another account's, excluded, archived, missing) is described the same way: the label never names it.
 */
export async function describeHistoryRead(client: Queryable, caller: HistoryCaller, tool: 'list_sessions' | 'search_history' | 'read_history', args: { scope?: string; query?: string; sessionId?: string }): Promise<string> {
  if (tool === 'read_history' && args.sessionId && UUID.test(args.sessionId)) {
    const session = await client.query<{ started_at: Date; topic: string; project_id: string }>(
      `SELECT s.started_at, p.topic, s.project_id FROM learning_sessions s JOIN projects p ON p.id = s.project_id
       WHERE s.id = $1 AND p.account_id = $2 AND (p.id = $3 OR (NOT p.exclude_from_other_projects_search AND ${NOT_ARCHIVED}))`, [args.sessionId, caller.accountId, caller.projectId]);
    const row = session.rows[0];
    if (!row) return 'storico:una sessione passata';
    const day = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(row.started_at);
    return row.project_id === caller.projectId ? `storico:la sessione del ${day}` : `storico:il progetto «${row.topic}»`;
  }
  if (tool === 'list_sessions') return 'storico:l’elenco delle sessioni';
  return 'storico:i messaggi passati';
}
