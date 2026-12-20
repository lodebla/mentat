import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  minimizePersonalData,
  minimizePersonalDataIn,
  telemetryConsent,
  TECHNICAL_RETENTION_MS,
  type TelemetryDecisionState,
} from '@mentat/engine';

/**
 * The Content level of the telemetry (§16.9; I13). A periodic work of the worker reads what is already saved (conversation
 * entries, exercises, answers with their verdict, contestations, artifacts) and prepares telemetry copies, distinct from the
 * originals, only for accounts whose Content is authorized now (administrator decision and learner consent for the current
 * information text and destination; never minors or test accounts) and only for sources produced after those decisions.
 * Private sources never leave: projects that ever had a private repository (local folder, internal host, token), attachments,
 * reads of other projects. Of public code only references leave. Texts are minimized before they are stored in the copy.
 */
export const CONTENT_CATEGORIES = ['answer_verdict', 'contestation', 'transcript', 'exercise', 'artifact'] as const;
export type ContentCategory = typeof CONTENT_CATEGORIES[number];
type SourceKind = 'tutor_entry' | 'exercise' | 'evidence' | 'contestation' | 'artifact';

export interface ContentTelemetryContext {
  readonly now: Date;
  /** The destination declared to the learners; without it nothing is prepared or sent. */
  readonly destination: string | null;
  readonly informationVersion: string;
  readonly deploymentMode: 'self-hosted' | 'managed';
}

export interface AuthorizedAccount {
  readonly since: number;
  readonly identifiers: readonly string[];
}

/** Sources per kind and run: a backlog is drained over the following runs. */
const PREPARATION_BATCH = 200;

const ADMISSIBLE_PROJECT = `
  NOT EXISTS (SELECT 1 FROM repository_imports pi WHERE pi.project_id = p.id AND (pi.is_private OR pi.private))
  AND NOT EXISTS (SELECT 1 FROM repository_sources ps WHERE ps.project_id = p.id AND (ps.is_private OR ps.private))
  AND NOT EXISTS (SELECT 1 FROM project_events ne WHERE ne.project_id = p.id AND ne.event_type IN ('notebook_changed', 'web_search_changed'))
  AND NOT EXISTS (SELECT 1 FROM tutor_blocks b WHERE b.project_id=p.id AND b.type='coding')
  AND COALESCE((SELECT l.transition FROM object_lifecycle_events l
                WHERE l.project_id = p.id AND l.object_type = 'project' AND l.object_id = p.id::text
                ORDER BY l.transition_order DESC LIMIT 1), 'restored') <> 'archived'`;

/**
 * Accounts for which the level is authorized now, each with the position after which its sources are covered by the current decisions.
 * Shared with Quality (I14): the same decisions, read the same way, by the same rule of the engine.
 */
export async function authorizedAccounts(database: Pool | PoolClient, context: ContentTelemetryContext, level: 'content' | 'quality' = 'content'): Promise<Map<string, AuthorizedAccount>> {
  const authorized = new Map<string, AuthorizedAccount>();
  if (context.destination === null) return authorized;
  const rows = await database.query<{
    account_id: string; email: string; username: string | null; birth_year: number | null; is_test: boolean;
    scope: 'instance' | 'account' | null; level: 'diagnostics' | 'quality' | 'content' | null; enabled: boolean | null;
    destination: string | null; information_version: string | null; content_seq: string | null;
  }>(
    `SELECT a.id AS account_id, a.email, a.username, a.birth_year, a.is_test,
            d.scope, d.level, d.enabled, d.destination, d.information_version, d.content_seq
     FROM accounts a
     LEFT JOIN LATERAL (
       SELECT DISTINCT ON (scope, level) scope, level, enabled, destination, information_version, content_seq
       FROM telemetry_decisions
       WHERE (scope = 'instance' AND account_id IS NULL) OR (scope = 'account' AND account_id = a.id)
       ORDER BY scope, level, decided_at DESC, decision_order DESC
     ) d ON true
     WHERE a.deactivated_at IS NULL AND NOT a.is_test
       AND ($1::text = 'quality' OR EXISTS (SELECT 1 FROM telemetry_decisions c WHERE c.scope = 'account' AND c.account_id = a.id AND c.level = 'content' AND c.enabled))`,
    [level],
  );
  const accounts = new Map<string, { row: typeof rows.rows[number]; decisions: TelemetryDecisionState[] }>();
  for (const row of rows.rows) {
    const account = accounts.get(row.account_id) ?? { row, decisions: [] };
    accounts.set(row.account_id, account);
    if (row.scope && row.level && row.information_version !== null && row.content_seq !== null) {
      account.decisions.push({
        scope: row.scope, level: row.level, enabled: row.enabled ?? false, destination: row.destination,
        informationVersion: row.information_version, order: Number(row.content_seq),
      });
    }
  }
  for (const [accountId, { row, decisions }] of accounts) {
    const consent = telemetryConsent({
      deploymentMode: context.deploymentMode, birthYear: row.birth_year, isTest: row.is_test, now: context.now,
      destination: context.destination, informationVersion: context.informationVersion, decisions,
    });
    const since = level === 'content' ? consent.contentSince : consent.qualitySince;
    if (since !== null) {
      authorized.set(accountId, { since, identifiers: [row.email, row.email.split('@')[0]!, ...(row.username ? [row.username] : [])] });
    }
  }
  return authorized;
}

interface ProjectFacts {
  readonly repository: { readonly url: string; readonly commit: string | null } | null;
  readonly hasRepository: boolean;
  readonly hasAttachments: boolean;
  readonly attachmentNames: readonly string[];
  /** Titles of the concepts of the approved roadmap: a lone capitalized word that is exactly one of them is not a name. */
  readonly conceptTitles: readonly string[];
  readonly commits: ReadonlyMap<string, string>;
}

async function readProjectFacts(database: PoolClient, projectIds: readonly string[]): Promise<Map<string, ProjectFacts>> {
  const rows = await database.query<{
    id: string; source_url: string | null; source_commit: string | null; has_import: boolean; has_attachments: boolean;
    attachment_names: string[]; concept_titles: string[]; snapshots: Record<string, string> | null;
  }>(
    `SELECT p.id, s.url AS source_url, current.commit_id AS source_commit,
            EXISTS (SELECT 1 FROM repository_imports i WHERE i.project_id = p.id) AS has_import,
            (p.first_attachment_at IS NOT NULL OR EXISTS (SELECT 1 FROM project_attachments a WHERE a.project_id = p.id)) AS has_attachments,
            COALESCE((SELECT array_agg(a.name) FROM project_attachments a WHERE a.project_id = p.id), '{}') AS attachment_names,
            COALESCE((SELECT array_agg(c->>'title') FROM project_roadmaps r, jsonb_array_elements(r.proposal->'concepts') c
                      WHERE r.project_id = p.id AND r.status = 'approved'), '{}') AS concept_titles,
            (SELECT jsonb_object_agg(snap.id::text, snap.commit_id) FROM repository_snapshots snap WHERE snap.project_id = p.id) AS snapshots
     FROM projects p
     LEFT JOIN repository_sources s ON s.project_id = p.id
     LEFT JOIN repository_snapshots current ON current.id = s.current_snapshot_id
     WHERE p.id = ANY($1::uuid[])`,
    [projectIds],
  );
  return new Map(rows.rows.map((row) => [row.id, {
    repository: row.source_url ? { url: row.source_url, commit: row.source_commit } : null,
    hasRepository: row.source_url !== null || row.has_import,
    hasAttachments: row.has_attachments,
    attachmentNames: row.attachment_names,
    conceptTitles: row.concept_titles,
    commits: new Map(Object.entries(row.snapshots ?? {})),
  }]));
}

/** A line that looks like code rather than prose: indented, ending in a block or statement mark, or with operators of a language. */
const CODE_LINE = /^(?:\t| {4})|[;{}]\s*$|=>|[=!<>]=|\b(?:def|class|function|import|from|return|const|let|var|public|private|static|void|elif|SELECT|INSERT|UPDATE|DELETE|WHERE|#include)\b.*[(){}=:;,]|\w\([^)]*\)\s*[:{;]?\s*$/;

/**
 * In a project with a repository, code written in a text may be the repository's: it never leaves, only references do. Fenced and
 * inline code goes, and so does every line that looks like code; in doubt a line of prose with operators goes too.
 */
function withoutCode(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, '[codice omesso]').replace(/`[^`\n]+`/g, '[codice omesso]')
    .split('\n').map((line) => (CODE_LINE.test(line) ? '[codice omesso]' : line)).join('\n');
}

interface Prepared {
  readonly kind: SourceKind;
  readonly sourceId: string;
  readonly accountId: string;
  readonly projectId: string;
  readonly sessionId: string | null;
  readonly seq: number;
  /** Null: the source is considered and nothing of it may be sent. */
  readonly copy: { readonly category: ContentCategory; readonly fields: Record<string, unknown> } | null;
}

interface CitationLike { readonly path?: unknown; readonly snapshotId?: unknown; readonly source?: unknown; readonly startLine?: unknown; readonly endLine?: unknown }

function references(facts: ProjectFacts, citations: readonly CitationLike[], readSources: readonly string[]) {
  if (!facts.repository) return [];
  const { url, commit } = facts.repository;
  const cited = citations.filter((citation) => citation.source === undefined && typeof citation.path === 'string').map((citation) => ({
    url, commit: (typeof citation.snapshotId === 'string' ? facts.commits.get(citation.snapshotId) : undefined) ?? commit, file: citation.path as string,
    ...(typeof citation.startLine === 'number' ? { startLine: citation.startLine } : {}),
    ...(typeof citation.endLine === 'number' ? { endLine: citation.endLine } : {}),
  }));
  const read = readSources.filter((label) => label.startsWith('repository:') && !/^repository:(?:Elenco|Ricerca) /.test(label))
    .map((label) => ({ url, commit, file: label.slice('repository:'.length) }));
  return [...cited, ...read];
}

/**
 * What a turn read beyond the roadmap: another project's history, an attachment, or the repository. A turn whose read marks an
 * erasure rewrote (`content_excluded`, fixed by a trigger of migration 0062) counts as a private read: in doubt nothing of it leaves.
 */
function turnReads(turn: { readonly read_sources: readonly string[]; readonly confirmed_reads: unknown; readonly content_excluded: boolean }, citations: readonly CitationLike[]) {
  return {
    privateRead: turn.content_excluded
      || turn.read_sources.some((label) => label.startsWith('storico:'))
      || citations.some((citation) => citation.source !== undefined)
      || JSON.stringify(turn.confirmed_reads ?? []).includes('"attachmentId"'),
    repositoryRead: turn.read_sources.some((label) => label.startsWith('repository:')) || citations.length > 0,
  };
}

interface ExerciseItem { readonly type?: unknown; readonly prompt?: unknown; readonly options?: unknown; readonly evaluation?: unknown }

/** A stored JSON value read as an object, or null. */
function jsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((entry) => { const text = jsonObject(entry)?.text; return typeof text === 'string' ? [text] : []; }) : [];
}

/** An exercise may be copied only when its preparation recorded that no private context reached it. */
function exerciseFields(item: ExerciseItem, provenance: { private?: unknown; repositorySnapshotId?: unknown } | null, facts: ProjectFacts, minimize: (text: string) => string) {
  if (provenance?.private !== false) return null;
  const type = typeof item.type === 'string' ? item.type : 'unknown';
  if (facts.hasRepository || typeof provenance.repositorySnapshotId === 'string') {
    return { type, references: facts.repository ? [{ url: facts.repository.url, commit: facts.repository.commit }] : [] };
  }
  return {
    type,
    prompt: typeof item.prompt === 'string' ? minimize(item.prompt) : null,
    options: texts(item.options).map(minimize),
    criteria: texts(jsonObject(item.evaluation)?.criteria).map(minimize),
  };
}

async function candidates(client: PoolClient, accounts: ReadonlyMap<string, AuthorizedAccount>) {
  const ids = [...accounts.keys()];
  const since = ids.map((id) => String(accounts.get(id)!.since));
  const covered = (alias: string) => `JOIN projects p ON p.id = ${alias}.project_id
    JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = p.account_id AND ${alias}.content_seq > c.since`;
  const notConsidered = (kind: SourceKind, id: string) => `NOT EXISTS (SELECT 1 FROM content_telemetry_copies cc WHERE cc.source_kind = '${kind}' AND cc.source_id = ${id})`;
  const preparation = `LEFT JOIN exercise_preparations ep ON ep.project_id = x.project_id AND ep.item_id = x.item->>'itemId' AND ep.status = 'admitted'
    LEFT JOIN tutor_turns xt ON xt.id = x.tutor_turn_id`;
  const parameters = [ids, since, PREPARATION_BATCH];
  const [entries, exercises, evidences, contestations, artifacts] = await Promise.all([
    client.query<{ id: string; project_id: string; session_id: string; account_id: string; content_seq: string; seq: number; author: 'learner' | 'tutor'; text: string; citations: CitationLike[]; read_sources: string[]; confirmed_reads: unknown; content_excluded: boolean }>(
      `SELECT e.id, e.project_id, e.session_id, p.account_id, e.content_seq, e.seq, e.author, e.text, e.citations, t.read_sources, t.confirmed_reads, t.content_excluded
       FROM tutor_entries e JOIN tutor_turns t ON t.id = e.turn_id ${covered('e')}
       WHERE t.status IN ('completed', 'failed') AND e.delivery_status = 'delivered' AND NOT e.interrupted
         AND ${notConsidered('tutor_entry', 'e.id')} AND ${ADMISSIBLE_PROJECT}
       ORDER BY e.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; session_id: string | null; account_id: string; content_seq: string; item: ExerciseItem; provenance: Record<string, unknown> | null }>(
      `SELECT x.id, x.project_id, xt.session_id, p.account_id, x.content_seq, x.item, ep.provenance
       FROM exercise_administrations x ${preparation} ${covered('x')}
       WHERE ${notConsidered('exercise', 'x.id')} AND ${ADMISSIBLE_PROJECT}
       ORDER BY x.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; session_id: string | null; account_id: string; content_seq: string; outcome: string; criteria: unknown; item: ExerciseItem; answer: unknown; provenance: Record<string, unknown> | null }>(
      `SELECT v.id, v.project_id, xt.session_id, p.account_id, v.content_seq, v.outcome, v.criteria, x.item, x.answer, ep.provenance
       FROM exercise_evidences v JOIN exercise_administrations x ON x.id = v.exercise_id ${preparation} ${covered('v')}
       WHERE ${notConsidered('evidence', 'v.id')} AND ${ADMISSIBLE_PROJECT}
       ORDER BY v.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; session_id: string | null; account_id: string; content_seq: string; reason: string | null; cause_note: string | null; outcome: string; item: ExerciseItem; provenance: Record<string, unknown> | null }>(
      `SELECT k.event_id AS id, k.project_id, xt.session_id, p.account_id, k.content_seq, k.reason, k.cause_note, v.outcome, x.item, ep.provenance
       FROM evidence_contestations k JOIN exercise_evidences v ON v.id = k.evidence_id JOIN exercise_administrations x ON x.id = k.exercise_id
         ${preparation} ${covered('k')}
       WHERE ${notConsidered('contestation', 'k.event_id')} AND ${ADMISSIBLE_PROJECT}
       ORDER BY k.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; session_id: string; account_id: string; content_seq: string; type: string; goal: string; status: string; source: string | null; semantic_summary: string | null; citations: CitationLike[]; entry_citations: CitationLike[]; read_sources: string[]; confirmed_reads: unknown; content_excluded: boolean }>(
      `SELECT a.id, a.project_id, a.session_id, p.account_id, a.content_seq, a.type, a.goal, a.status, a.source, a.semantic_summary,
              a.citations, e.citations AS entry_citations, t.read_sources, t.confirmed_reads, t.content_excluded
       FROM static_artifacts a JOIN tutor_entries e ON e.id = a.entry_id JOIN tutor_turns t ON t.id = e.turn_id ${covered('a')}
       WHERE a.status IN ('ready', 'fallback') AND ${notConsidered('artifact', 'a.id')} AND ${ADMISSIBLE_PROJECT}
       ORDER BY a.content_seq LIMIT $3`, parameters),
  ]);
  return { entries: entries.rows, exercises: exercises.rows, evidences: evidences.rows, contestations: contestations.rows, artifacts: artifacts.rows };
}

/** Prepares the copies of the sources not yet considered. Returns how many copies may now be sent. */
export async function prepareContentCopies(pool: Pool, context: ContentTelemetryContext): Promise<number> {
  const accounts = await authorizedAccounts(pool, context);
  if (accounts.size === 0) return 0;
  const client = await pool.connect();
  try {
    // Read committed after the account locks: a source erased before is not seen, an erasure after waits and sees these copies.
    await client.query('BEGIN');
    await lockContents(client, accounts.keys());
    const found = await candidates(client, accounts);
    const projectIds = [...new Set([...found.entries, ...found.exercises, ...found.evidences, ...found.contestations, ...found.artifacts].map((row) => row.project_id))];
    const projects = await readProjectFacts(client, projectIds);
    const prepared: Prepared[] = [];
    const minimization = (accountId: string, facts: ProjectFacts) =>
      ({ knownIdentifiers: [...accounts.get(accountId)!.identifiers, ...facts.attachmentNames], conceptTitles: facts.conceptTitles });
    const minimizer = (accountId: string, projectId: string) => {
      const facts = projects.get(projectId)!;
      const options = minimization(accountId, facts);
      return (text: string) => minimizePersonalData(facts.hasRepository ? withoutCode(text) : text, options);
    };
    const base = (kind: SourceKind, row: { id: string; project_id: string; session_id: string | null; account_id: string; content_seq: string }) =>
      ({ kind, sourceId: row.id, accountId: row.account_id, projectId: row.project_id, sessionId: row.session_id, seq: Number(row.content_seq) });

    for (const row of found.entries) {
      const facts = projects.get(row.project_id)!;
      const minimize = minimizer(row.account_id, row.project_id);
      const reads = turnReads(row, row.citations);
      let copy: Prepared['copy'] = { category: 'transcript', fields: { author: row.author, position: row.seq, text: minimize(row.text) } };
      if (row.author === 'tutor' && (reads.privateRead || (reads.repositoryRead && (facts.hasAttachments || !facts.repository)))) copy = null;
      else if (row.author === 'tutor' && reads.repositoryRead) {
        copy = { category: 'transcript', fields: { author: row.author, position: row.seq, references: references(facts, row.citations, row.read_sources) } };
      }
      prepared.push({ ...base('tutor_entry', row), copy });
    }
    for (const row of found.exercises) {
      const fields = exerciseFields(row.item, row.provenance, projects.get(row.project_id)!, minimizer(row.account_id, row.project_id));
      prepared.push({ ...base('exercise', row), copy: fields ? { category: 'exercise', fields: { ...fields, validation: 'admitted' } } : null });
    }
    for (const row of found.evidences) {
      const facts = projects.get(row.project_id)!;
      const minimize = minimizer(row.account_id, row.project_id);
      const exercise = exerciseFields(row.item, row.provenance, facts, minimize);
      const answer = jsonObject(row.answer);
      const criteria = Array.isArray(row.criteria) ? row.criteria.flatMap((entry) => { const met = jsonObject(entry)?.met; return typeof met === 'boolean' ? [{ met }] : []; }) : [];
      prepared.push({ ...base('evidence', row), copy: exercise ? { category: 'answer_verdict', fields: {
        exercise, verdict: row.outcome, criteria,
        answer: answer?.kind === 'dont_know' ? { kind: 'dont_know' } : facts.hasRepository ? { kind: 'answer' }
          : { kind: 'answer', response: minimizePersonalDataIn(answer?.response ?? null, minimization(row.account_id, facts)) },
      } } : null });
    }
    for (const row of found.contestations) {
      const minimize = minimizer(row.account_id, row.project_id);
      const exercise = exerciseFields(row.item, row.provenance, projects.get(row.project_id)!, minimize);
      prepared.push({ ...base('contestation', row), copy: exercise ? { category: 'contestation', fields: {
        exercise, verdict: row.outcome, motivation: row.reason === null ? null : minimize(row.reason), cause: row.cause_note,
      } } : null });
    }
    for (const row of found.artifacts) {
      const facts = projects.get(row.project_id)!;
      const minimize = minimizer(row.account_id, row.project_id);
      const allCitations = [...row.citations, ...row.entry_citations];
      const reads = turnReads(row, allCitations);
      let copy: Prepared['copy'] = null;
      if (!reads.privateRead && !(facts.hasAttachments && reads.repositoryRead)) {
        copy = facts.hasRepository
          ? { category: 'artifact', fields: { type: row.type, validation: row.status, references: references(facts, allCitations, row.read_sources) } }
          : { category: 'artifact', fields: {
              type: row.type, validation: row.status, goal: minimize(row.goal),
              summary: row.semantic_summary === null ? null : minimize(row.semantic_summary), source: row.source === null ? null : minimize(row.source),
            } };
      }
      prepared.push({ ...base('artifact', row), copy });
    }

    const subjects = await contentSubjects(client, [...new Set(prepared.filter(({ copy }) => copy).map(({ accountId }) => accountId))]);
    const collectedAt = context.now;
    const expiresAt = new Date(collectedAt.getTime() + TECHNICAL_RETENTION_MS);
    let copies = 0;
    for (const entry of prepared) {
      const id = randomUUID();
      const subject = subjects.get(entry.accountId);
      const record = entry.copy && subject ? {
        copyId: id, subject: subject.pseudonym, category: entry.copy.category,
        ...(entry.sessionId ? { conversation: createHmac('sha256', subject.key).update(entry.sessionId).digest('hex').slice(0, 32) } : {}),
        collectedAt: collectedAt.toISOString(), expiresAt: expiresAt.toISOString(), ...entry.copy.fields,
      } : null;
      const inserted = await client.query(
        `INSERT INTO content_telemetry_copies (id, account_id, project_id, session_id, source_kind, source_id, source_seq, category, record, collected_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11) ON CONFLICT (source_kind, source_id) DO NOTHING`,
        [id, entry.accountId, entry.projectId, entry.sessionId, entry.kind, entry.sourceId, entry.seq, record ? entry.copy!.category : null,
          record ? JSON.stringify(record) : null, collectedAt, expiresAt],
      );
      if (record && inserted.rowCount) copies++;
    }
    await client.query('COMMIT');
    return copies;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The pseudonym of each account (drawn once, at its first copy or deletion request) and the key of the pseudonyms of its conversations. */
export async function contentSubjects(client: PoolClient, accountIds: readonly string[]): Promise<Map<string, { pseudonym: string; key: Buffer }>> {
  for (const accountId of accountIds) {
    await client.query(
      'INSERT INTO content_telemetry_subjects (account_id, pseudonym, conversation_key) VALUES ($1, $2, $3) ON CONFLICT (account_id) DO NOTHING',
      [accountId, randomUUID(), randomBytes(32)],
    );
  }
  const rows = await client.query<{ account_id: string; pseudonym: string; conversation_key: Buffer }>(
    'SELECT account_id, pseudonym, conversation_key FROM content_telemetry_subjects WHERE account_id = ANY($1::uuid[])', [accountIds],
  );
  return new Map(rows.rows.map((row) => [row.account_id, { pseudonym: row.pseudonym, key: row.conversation_key }]));
}

/**
 * The same per-account lock the targeted erasure and the attachment sweep take first (`lockAccountContents`), taken here in a stable
 * order before any read: an erasure either committed before (its sources are no longer seen) or waits for this transaction (and
 * then sees the copies it wrote).
 */
export async function lockContents(client: PoolClient, accountIds: Iterable<string>): Promise<void> {
  for (const accountId of [...accountIds].sort()) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`mentat.contents.${accountId}`]);
  }
}

/** The source of the copy `k` still exists. */
const SOURCE_EXISTS = `CASE k.source_kind
      WHEN 'tutor_entry' THEN EXISTS (SELECT 1 FROM tutor_entries s WHERE s.id = k.source_id)
      WHEN 'exercise' THEN EXISTS (SELECT 1 FROM exercise_administrations s WHERE s.id = k.source_id)
      WHEN 'evidence' THEN EXISTS (SELECT 1 FROM exercise_evidences s WHERE s.id = k.source_id)
      WHEN 'contestation' THEN EXISTS (SELECT 1 FROM evidence_contestations s WHERE s.event_id = k.source_id)
      ELSE EXISTS (SELECT 1 FROM static_artifacts s WHERE s.id = k.source_id) END`;

/**
 * Withdraws the unsent copies matching `condition` (on alias `k`): one never handed to the collector is deleted; one already handed
 * to it keeps its row without content, so that its identifier remains for a deletion request. A copy withdrawn by a revocation (I16)
 * stays as a marker instead, «mai inviato» in «Dati inviati»: its source is not prepared again.
 */
async function withdrawCopies(client: PoolClient, condition: string, parameters: unknown[], revokedAt: Date | null = null): Promise<void> {
  if (revokedAt) {
    await client.query(
      `UPDATE content_telemetry_copies k SET record = NULL, category = NULL, withdrawn_at = $${parameters.length + 1}, withdrawn_reason = 'revoked'
       WHERE k.sent_at IS NULL AND k.record IS NOT NULL AND (${condition})`, [...parameters, revokedAt]);
    return;
  }
  await client.query(`DELETE FROM content_telemetry_copies k WHERE k.sent_at IS NULL AND k.record IS NOT NULL AND k.attempted_at IS NULL AND (${condition})`, parameters);
  await client.query(
    `UPDATE content_telemetry_copies k SET record = NULL, category = NULL
     WHERE k.sent_at IS NULL AND k.record IS NOT NULL AND k.attempted_at IS NOT NULL AND (${condition})`, parameters);
}

/**
 * The copies that may be sent now, after the consent, the revocation and the sources are checked again under the account locks: a
 * copy whose account is no longer authorized or whose source the current decisions do not cover stays as a marker that never leaves
 * (I16); one whose source no longer exists, or whose project was archived or became private meanwhile, is withdrawn without being
 * sent. The copies returned are marked as handed to the collector, with the declared destination, before the request starts. An
 * expired copy is never sent: only the fact that its source was considered remains, and an erased copy's reference goes at its expiry.
 */
export async function takeContentCopies(pool: Pool, context: ContentTelemetryContext, limit: number): Promise<{ id: string; record: Record<string, unknown> }[]> {
  await pool.query('DELETE FROM content_telemetry_copies WHERE erased_at IS NOT NULL AND expires_at <= $1', [context.now]);
  await pool.query(
    `UPDATE content_telemetry_copies SET record = NULL, category = NULL
     WHERE expires_at <= $1 AND record IS NOT NULL`, [context.now]);
  const accounts = await authorizedAccounts(pool, context);
  const ids = [...accounts.keys()];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockContents(client, ids);
    await withdrawCopies(client, `NOT EXISTS (SELECT 1 FROM unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) WHERE c.account_id = k.account_id AND k.source_seq > c.since)`,
      [ids, ids.map((id) => String(accounts.get(id)!.since))], context.now);
    await withdrawCopies(client, `NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = k.project_id AND ${ADMISSIBLE_PROJECT}) OR NOT ${SOURCE_EXISTS}`, []);
    const rows = await client.query<{ id: string; record: Record<string, unknown> }>(
      `UPDATE content_telemetry_copies SET attempted_at = $3, destination = $4
       WHERE id IN (SELECT id FROM content_telemetry_copies WHERE sent_at IS NULL AND record IS NOT NULL AND account_id = ANY($1::uuid[])
                    ORDER BY source_seq LIMIT $2)
       RETURNING id, record`,
      [ids, limit, context.now, context.destination],
    );
    await client.query('COMMIT');
    return rows.rows;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** After a 2xx response: also on a copy erased while it was in flight, whose reference then records the send. */
export async function markContentCopiesSent(pool: Pool, ids: readonly string[], now: Date): Promise<void> {
  await pool.query('UPDATE content_telemetry_copies SET sent_at = $2 WHERE id = ANY($1::uuid[]) AND sent_at IS NULL AND attempted_at IS NOT NULL', [ids, now]);
}

/**
 * After a request that ended with no answer (timeout, network error): the collector may hold these copies, so they stay handed over for
 * good, also if a later attempt is refused. They are retried with the same identifier and expiry.
 */
export async function markContentCopiesUncertain(pool: Pool, ids: readonly string[], now: Date): Promise<void> {
  await pool.query('UPDATE content_telemetry_copies SET uncertain_at = COALESCE(uncertain_at, $2) WHERE id = ANY($1::uuid[]) AND sent_at IS NULL', [ids, now]);
}

/**
 * After an explicit refusal of the collector (a 4xx answer), when no earlier attempt was uncertain: the collector did not take these
 * copies. A copy still to send, or withdrawn by a revocation, is again one never handed over (prepared, or never sent); the reference of
 * a copy erased or withdrawn meanwhile goes, as no deletion request has anything to name.
 */
export async function markContentCopiesRefused(pool: Pool, ids: readonly string[]): Promise<void> {
  const handed = 'id = ANY($1::uuid[]) AND sent_at IS NULL AND attempted_at IS NOT NULL AND uncertain_at IS NULL';
  await pool.query(`DELETE FROM content_telemetry_copies WHERE ${handed} AND (erased_at IS NOT NULL OR (record IS NULL AND withdrawn_at IS NULL))`, [ids]);
  await pool.query(`UPDATE content_telemetry_copies SET attempted_at = NULL WHERE ${handed} AND erased_at IS NULL AND (record IS NOT NULL OR withdrawn_at IS NOT NULL)`, [ids]);
}

/** In the archive transaction: the copies of the project not yet sent are open work, closed with it (R14). */
export async function closeContentCopiesOfArchivedProject(client: PoolClient, projectId: string): Promise<void> {
  await withdrawCopies(client, 'k.project_id = $1', [projectId]);
}

/** A Content copy the collector may hold, named by a deletion request (I16): where it was sent and until when it is kept there. */
export interface TelemetryHeldObject {
  readonly id: string;
  readonly accountId: string;
  readonly destination: string | null;
  readonly expiresAt: Date;
}

/**
 * Targeted erasure, under the account lock its caller holds: the copies of erased sources (all those of an erased project) go. A
 * copy never handed to the collector is deleted; of one handed to it (sent, or in flight) only its identifier, account and expiry
 * remain, so that a deletion request can name it to the collection service; nothing leads back to the source, project or session.
 * Returns the copies handed over that no deletion request named yet, for the request of the erasure (I16).
 */
export async function eraseContentCopies(client: PoolClient, input: { readonly projectIds: readonly string[]; readonly wholeProject: boolean; readonly now: Date }): Promise<TelemetryHeldObject[]> {
  const erased = `k.project_id = ANY($1::uuid[]) AND ($2::boolean OR NOT ${SOURCE_EXISTS})`;
  await client.query(`DELETE FROM content_telemetry_copies k WHERE ${erased} AND k.attempted_at IS NULL`, [input.projectIds, input.wholeProject]);
  const references = await client.query<{ id: string; account_id: string; destination: string | null; expires_at: Date; named: boolean }>(
    `UPDATE content_telemetry_copies k SET record = NULL, category = NULL, source_id = NULL, project_id = NULL, session_id = NULL, erased_at = $3
     WHERE ${erased} AND k.attempted_at IS NOT NULL AND k.erased_at IS NULL
     RETURNING k.id, k.account_id, k.destination, k.expires_at, k.withdrawn_reason IS NOT DISTINCT FROM 'deletion_requested' AS named`,
    [input.projectIds, input.wholeProject, input.now],
  );
  return references.rows.filter((row) => !row.named && row.expires_at > input.now)
    .map((row) => ({ id: row.id, accountId: row.account_id, destination: row.destination, expiresAt: row.expires_at }));
}
