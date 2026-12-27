import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { appendProjectEvent } from './assessment';
import { normalizeCitation, type RoadmapStructure } from '@mentat/engine';
import { projectSchedule } from './study-memory';
import { calculateProjectLearning, persistProjectLearning, readMemoryObservations } from './learning-progress';
import { readProjectMemoryPolicy } from './memory-policies';
import { eraseContentCopies } from './content-telemetry';
import { eraseQualityAggregates } from './quality-telemetry';
import { withdrawAccountDataExports } from './data-exports';
import { requestErasureTelemetryDeletion } from './telemetry-deletion';

export type ErasureObjectType = 'project' | 'session';
/** What the deletion register records: besides the targeted objects, an attachment erased once its window ran out (G16). */
export type DeletionRegisterType = ErasureObjectType | 'attachment';
export type ErasureOutcome = 'erased' | 'already_erased' | 'not_found';

interface DeletionRow {
  id: string;
}

interface ProjectRow {
  id: string;
}

interface SessionFactRow {
  project_id: string;
  seq: number;
  event_id: string;
  event_type: string;
  session_id: string | null;
  caused_by: string | null;
  refs: Record<string, string>;
}

const historicalFactTypes = ['target_learned', 'concept_learned', 'access_granted', 'relaxed_unlock'];

function dropErasedArtifacts(value: unknown, ids: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.filter((entry: unknown) => !(entry && typeof entry === 'object' &&
    'artifactId' in entry && typeof entry.artifactId === 'string' && ids.has(entry.artifactId))).map((entry) => dropErasedArtifacts(entry, ids));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, dropErasedArtifacts(entry, ids)]));
}

/** Reuse shares live identity by FK, but published snapshots in other sessions carry copies. */
async function eraseReusedArtifactCopies(client: PoolClient, sessionId: string, projectIds: string[]): Promise<void> {
  const owned = await client.query<{ id: string }>(
    'SELECT id FROM static_artifacts WHERE session_id=$1 UNION ALL SELECT id FROM tutor_blocks WHERE session_id=$1', [sessionId]);
  const ids = new Set(owned.rows.map(({ id }) => id));
  if (ids.size === 0) return;
  const patterns = [...ids].map((id) => `%${id}%`);
  const events = await client.query<{ event_id: string; data: unknown }>(
    `SELECT event_id, data FROM project_events WHERE project_id=ANY($1::uuid[])
       AND session_id IS DISTINCT FROM $2 AND data::text LIKE ANY($3::text[])`, [projectIds, sessionId, patterns]);
  for (const { event_id, data } of events.rows) {
    await client.query('UPDATE project_events SET data=$2::jsonb WHERE event_id=$1', [event_id, JSON.stringify(dropErasedArtifacts(data, ids))]);
  }
  await client.query(
    `UPDATE provider_attempts a SET raw_output=NULL, trace=NULL FROM tutor_turns t
     WHERE t.id=a.tutor_turn_id AND t.project_id=ANY($1::uuid[]) AND t.session_id<>$2
       AND a.raw_output#>>'{args,artifact,artifactId}'=ANY($3::text[])`, [projectIds, sessionId, [...ids]]);
  await client.query(
    `UPDATE project_events SET refs=refs-'artifactId' WHERE project_id=ANY($1::uuid[])
       AND session_id IS DISTINCT FROM $2 AND refs->>'artifactId'=ANY($3::text[])`, [projectIds, sessionId, [...ids]]);
  await client.query(
    `DELETE FROM commands WHERE project_id=ANY($1::uuid[]) AND command_type IN ('record_artifact_interaction','save_code_workspace')
       AND payload->>'artifactId'=ANY($2::text[])`, [projectIds, [...ids]]);
}

function redactEvidenceReferences(value: unknown, deleted: ReadonlySet<string>, field = ''): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const isEvidenceReference = field === 'evidenceId' || field === 'firstEvidenceId' || field.endsWith('EvidenceIds');
    return isEvidenceReference && deleted.has(value)
      ? { value: 'supporto cancellato su richiesta', changed: true }
      : { value, changed: false };
  }
  if (Array.isArray(value)) {
    const entries = value.map((entry) => redactEvidenceReferences(entry, deleted, field));
    return { value: entries.map((entry) => entry.value), changed: entries.some((entry) => entry.changed) };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const entries = Object.entries(value).map(([key, entry]) => {
      const result = redactEvidenceReferences(entry, deleted, key);
      changed ||= result.changed;
      return [key, result.value];
    });
    return { value: Object.fromEntries(entries), changed };
  }
  return { value, changed: false };
}

const ERASED_QUOTE = 'cancellato su richiesta';

/**
 * The verification of a quote accepts it through `normalizeCitation` (case, punctuation, spaces): so does the erasure, or a quote the code
 * accepted would survive the message it came from. An empty normalized quote names no words.
 */
function quoteIsIn(quote: string, erasedTexts: readonly string[]): boolean {
  const normalized = normalizeCitation(quote);
  return normalized.length > 0 && erasedTexts.some((text) => normalizeCitation(text).includes(normalized));
}

/** The arguments of a Tutor action that quote the learner: a request (`learnerRequest`) and the claim to know a target already (`alreadyKnown`, TAUGHT). */
const QUOTING_ARGUMENTS = ['learnerRequest', 'alreadyKnown'] as const;

/**
 * The output of a Tutor call as it may be kept, decided under the project lock an erase takes: a quote of its `learnerRequest` or
 * `alreadyKnown` stays only while some learner message of the project still holds those words and the turn is still the one the project
 * waits for. An erase that ran while the reply was on its way has removed the words (and scans only what is stored), a turn that was
 * superseded will never use them.
 */
export async function storableTutorOutput(client: PoolClient, projectId: string, turnId: string, output: { action: string; args: Record<string, unknown> }): Promise<{ action: string; args: Record<string, unknown> }> {
  const quoting = QUOTING_ARGUMENTS.filter((key) => {
    const argument = output.args[key];
    return argument && typeof argument === 'object' && typeof (argument as { quote?: unknown }).quote === 'string';
  });
  if (quoting.length === 0) return output;
  const turn = await client.query(
    `SELECT 1 FROM tutor_turns t JOIN projects p ON p.id = t.project_id WHERE t.id = $1 AND t.status = 'running' AND p.activation_version = t.activation_version`, [turnId]);
  const texts = (await client.query<{ text: string }>("SELECT text FROM tutor_entries WHERE project_id = $1 AND author = 'learner'", [projectId])).rows.map((row) => row.text);
  const args = { ...output.args };
  for (const key of quoting) {
    const argument = args[key] as { quote: string };
    if (!turn.rowCount || !quoteIsIn(argument.quote, texts)) args[key] = { ...argument, quote: ERASED_QUOTE, erased: true };
  }
  return { ...output, args };
}

/** A selection decision (and a public view of it) keeps the words the learner quoted: when the message goes, so does the quote. */
function redactLearnerQuotes(value: unknown, erasedTexts: readonly string[], markErased = false): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    const entries = value.map((entry) => redactLearnerQuotes(entry, erasedTexts, markErased));
    return { value: entries.map((entry) => entry.value), changed: entries.some((entry) => entry.changed) };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const entries = Object.entries(value).map(([key, entry]) => {
      if ((QUOTING_ARGUMENTS as readonly string[]).includes(key) && entry && typeof entry === 'object' && typeof (entry as { quote?: unknown }).quote === 'string'
        && quoteIsIn((entry as { quote: string }).quote, erasedTexts)) {
        changed = true;
        return [key, { ...entry, quote: ERASED_QUOTE, ...(markErased ? { erased: true } : {}) }];
      }
      const result = redactLearnerQuotes(entry, erasedTexts, markErased);
      changed ||= result.changed;
      return [key, result.value];
    });
    return { value: Object.fromEntries(entries), changed };
  }
  return { value, changed: false };
}

/**
 * The decision stored with every other administration of the projects (and the events that show it) can name evidence of the erased
 * session in its window and quote a message of it: both references go.
 */
async function eraseSelectionCopies(client: PoolClient, projectIds: string[], evidenceIds: ReadonlySet<string>, erasedTexts: readonly string[]): Promise<void> {
  const administrations = await client.query<{ id: string; selection_decision: unknown }>(
    'SELECT id, selection_decision FROM exercise_administrations WHERE project_id = ANY($1::uuid[]) AND selection_decision IS NOT NULL', [projectIds],
  );
  for (const row of administrations.rows) {
    const redacted = redactEvidenceReferences(row.selection_decision, evidenceIds);
    const unquoted = redactLearnerQuotes(redacted.value, erasedTexts);
    if (redacted.changed || unquoted.changed) await client.query('UPDATE exercise_administrations SET selection_decision = $2::jsonb WHERE id = $1', [row.id, JSON.stringify(unquoted.value)]);
  }
  // The decisions of the blocks (no administration holds them) name the same evidence and quote the same words.
  const blocks = await client.query<{ id: string; decision: unknown }>('SELECT id, decision FROM exercise_selection_blocks WHERE project_id = ANY($1::uuid[])', [projectIds]);
  for (const row of blocks.rows) {
    const redacted = redactEvidenceReferences(row.decision, evidenceIds);
    const unquoted = redactLearnerQuotes(redacted.value, erasedTexts);
    if (redacted.changed || unquoted.changed) await client.query('UPDATE exercise_selection_blocks SET decision = $2::jsonb WHERE id = $1', [row.id, JSON.stringify(unquoted.value)]);
  }
  // A preparation that waits to administer an exercise keeps the quote of the request it will be selected with.
  const continuations = await client.query<{ work_id: string; administration_request: unknown }>(
    "SELECT work_id, administration_request FROM exercise_preparations WHERE project_id = ANY($1::uuid[]) AND administration_request::text LIKE '%learnerRequest%'", [projectIds],
  );
  for (const row of continuations.rows) {
    // The continuation is operational input of the selection, not an audit: a request whose words are gone is dropped, never kept with a placeholder
    // the selection would look for among the messages. The placeholder stays only in the audit records above.
    if (!redactLearnerQuotes(row.administration_request, erasedTexts).changed) continue;
    const operational = { ...(row.administration_request as Record<string, unknown>) };
    delete operational.learnerRequest;
    await client.query('UPDATE exercise_preparations SET administration_request = $2::jsonb WHERE work_id = $1', [row.work_id, JSON.stringify(operational)]);
  }
  // The Tutor's accepted action is kept as the attempt's output with every argument, the quote among them. Measures, costs and identity stay.
  const attempts = await client.query<{ id: string; raw_output: unknown }>(
    "SELECT id, raw_output FROM provider_attempts WHERE tutor_turn_id IN (SELECT id FROM tutor_turns WHERE project_id = ANY($1::uuid[])) AND (raw_output::text LIKE '%learnerRequest%' OR raw_output::text LIKE '%alreadyKnown%')", [projectIds],
  );
  for (const row of attempts.rows) {
    // A Tutor output kept for the recovery of its turn: the placeholder is marked, so the recovery never reads it as a quote.
    const unquoted = redactLearnerQuotes(row.raw_output, erasedTexts, true);
    if (unquoted.changed) await client.query('UPDATE provider_attempts SET raw_output = $2::jsonb WHERE id = $1', [row.id, JSON.stringify(unquoted.value)]);
  }
  const events = await client.query<{ event_id: string; data: unknown }>(
    "SELECT event_id, data FROM project_events WHERE project_id = ANY($1::uuid[]) AND data::text LIKE '%learnerRequest%'", [projectIds],
  );
  for (const row of events.rows) {
    const unquoted = redactLearnerQuotes(row.data, erasedTexts);
    if (unquoted.changed) await client.query('UPDATE project_events SET data = $2::jsonb WHERE event_id = $1', [row.event_id, JSON.stringify(unquoted.value)]);
  }
}

async function redactLearningConcessions(client: PoolClient, projectIds: string[], evidenceIds: string[]): Promise<void> {
  if (evidenceIds.length === 0) return;
  const facts = await client.query<{ project_id: string; fact_type: string; fact_key: string; fact: Record<string, unknown> }>(
    'SELECT project_id, fact_type, fact_key, fact FROM learning_concessions WHERE project_id = ANY($1::uuid[])',
    [projectIds],
  );
  const deleted = new Set(evidenceIds);
  for (const row of facts.rows) {
    const redacted = redactEvidenceReferences(row.fact, deleted);
    if (!redacted.changed) continue;
    await client.query(
      `UPDATE learning_concessions SET fact = $4::jsonb WHERE project_id = $1 AND fact_type = $2 AND fact_key = $3`,
      [row.project_id, row.fact_type, row.fact_key, JSON.stringify({ ...(redacted.value as Record<string, unknown>), supportDeleted: true })],
    );
  }
}

function eraseExerciseProjections(value: unknown, exerciseIds: ReadonlySet<string>, evidenceIds: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value
    // Orientation observations (supportResponses, supersededResponses) copy the answer under administrationId/evidenceId.
    .filter((entry) => !(entry && typeof entry === 'object' && (
      ('exerciseId' in entry && exerciseIds.has(String(entry.exerciseId))) ||
      ('administrationId' in entry && exerciseIds.has(String(entry.administrationId))) ||
      ('evidenceId' in entry && 'response' in entry && evidenceIds.has(String(entry.evidenceId))))))
    .map((entry) => eraseExerciseProjections(entry, exerciseIds, evidenceIds));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) => {
    if (['memory', 'memorySnapshot', 'learning'].includes(key) && [...evidenceIds].some((id) => JSON.stringify(entry).includes(id))) return [];
    return [[key, eraseExerciseProjections(entry, exerciseIds, evidenceIds)]];
  }));
}

async function rebuildErasedMemory(client: PoolClient, projectId: string, eventId: string, seq: number, now: Date): Promise<void> {
  await client.query('DELETE FROM target_memory_states WHERE project_id = $1', [projectId]);
  await client.query('DELETE FROM project_learning_cache WHERE project_id = $1', [projectId]);
  const roadmap = await client.query<{ proposal: RoadmapStructure }>("SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'", [projectId]);
  if (!roadmap.rows[0]) return;
  const observations = await readMemoryObservations(client, projectId);
  const policy = await readProjectMemoryPolicy(client, projectId);
  const schedule = await projectSchedule(client, projectId, observations, policy);
  for (const target of roadmap.rows[0].proposal.targets) {
    const result = await schedule.forTarget(target.id, target.revision);
    await client.query(`INSERT INTO target_memory_states (project_id, target_id, target_revision, last_event_seq, memory, policy)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`, [projectId, target.id, target.revision, seq, JSON.stringify(result.memory), JSON.stringify(result.policy)]);
    await client.query(`INSERT INTO memory_snapshots (id, project_id, event_id, event_seq, target_id, target_revision, memory, policy)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`, [randomUUID(), projectId, eventId, seq, target.id, target.revision, JSON.stringify(result.memory), JSON.stringify(result.policy)]);
  }
  const learning = await calculateProjectLearning(client, projectId, now);
  if (learning) {
    await persistProjectLearning(client, projectId, learning);
    await client.query('INSERT INTO project_learning_cache (project_id, last_event_seq, learning) VALUES ($1, $2, $3::jsonb)', [projectId, seq, JSON.stringify(learning)]);
  }
}

interface ErasedAttachment {
  id: string;
  project_id: string;
  logical_path: string;
  sent_at: Date;
}

/** The attachments sent with this session's messages: learner content of the session, not of the project. */
async function sessionAttachments(client: PoolClient, sessionId: string): Promise<ErasedAttachment[]> {
  const result = await client.query<ErasedAttachment>(
    `SELECT id, project_id, logical_path, sent_at FROM project_attachments
     WHERE message_entry_id IN (SELECT id FROM tutor_entries WHERE session_id = $1)`,
    [sessionId],
  );
  return result.rows;
}

const idPatterns = (ids: readonly string[]): string[] => ids.map((id) => `%${id}%`);

/** Administered exercises that embed a passage of an attachment: the item is immutable, so it goes with its source. */
async function exercisesQuotingAttachments(client: PoolClient, attachments: readonly ErasedAttachment[]): Promise<string[]> {
  if (attachments.length === 0) return [];
  const result = await client.query<{ id: string }>(
    'SELECT id FROM exercise_administrations WHERE project_id = ANY($1::uuid[]) AND item::text LIKE ANY($2::text[])',
    [[...new Set(attachments.map((entry) => entry.project_id))], idPatterns(attachments.map((entry) => entry.id))],
  );
  return result.rows.map((row) => row.id);
}

interface DerivedFromSession { workIds: string[]; administrationIds: string[]; evidenceIds: string[] }

/**
 * Pool items made from what a session erasure removes go with it, and so does everything made from them: a preparation's provenance names
 * the exercises and evidences whose errors shaped it and the chat summary built from the session. An administered item is immutable, so its
 * copies go too, and each of those is in turn a source for items made later (the generator only sees the latest exercises, so a late item
 * can name an intermediate one and not the erased one). The set is expanded until it stops growing.
 *
 * A chat summary is built incrementally: a later one stores only the entries it adds and reaches the earlier ones through `based_on_id`,
 * so every summary that extends an affected one is affected too.
 */
async function derivedFromSession(client: PoolClient, sessionId: string, baseExerciseIds: readonly string[], referencedWorkIds: readonly string[]): Promise<DerivedFromSession> {
  const lineage = await client.query<{ id: string }>(
    `WITH RECURSIVE lineage AS (
       SELECT id FROM context_summaries
       WHERE session_id = $1 OR source_entry_ids && COALESCE((SELECT array_agg(id) FROM tutor_entries WHERE session_id = $1), '{}'::uuid[])
       UNION
       SELECT summary.id FROM context_summaries summary JOIN lineage ON summary.based_on_id = lineage.id)
     SELECT id FROM lineage`,
    [sessionId],
  );
  const summaryIds = lineage.rows.map((row) => row.id);
  const requested = await client.query<{ work_id: string }>(`SELECT work_id FROM exercise_preparations WHERE administration_request->>'sessionId' = $1`, [sessionId]);
  // The preparations the erasure removes anyway: those the session asked for and those its events refer to. Whatever replaces one of their items goes too.
  const erasedWorkIds = new Set([...requested.rows.map((row) => row.work_id), ...referencedWorkIds]);
  const administrations = new Set(baseExerciseIds);
  const derivedAdministrations = new Set<string>();
  const workIds = new Set<string>();
  const evidenceIds = new Set<string>();
  for (let grown = true; grown;) {
    grown = false;
    const evidences = await client.query<{ id: string }>('SELECT id FROM exercise_evidences WHERE exercise_id = ANY($1::uuid[])', [[...administrations]]);
    for (const { id } of evidences.rows) evidenceIds.add(id);
    // A replacement is made from the whole retired item, so it comes from whatever the retired item came from: `replaces_item_id` is set when
    // the replacement is requested, which also covers a replacement still being prepared.
    const derived = await client.query<{ work_id: string; administration_id: string | null }>(
      `SELECT p.work_id, a.id AS administration_id FROM exercise_preparations p
       LEFT JOIN exercise_administrations a ON a.project_id = p.project_id AND a.item->>'itemId' = p.item_id
       WHERE (p.provenance IS NOT NULL AND (
         p.provenance->'seenExerciseIds' ?| $1::text[]
         OR p.provenance->'evidenceIds' ?| $2::text[]
         OR p.provenance->>'chatSummaryId' = ANY($3::text[])))
         OR p.replaces_item_id IN (SELECT item_id FROM exercise_preparations WHERE work_id = ANY($4::uuid[]) AND item_id IS NOT NULL)`,
      [[...administrations], [...evidenceIds], summaryIds, [...erasedWorkIds, ...workIds]],
    );
    for (const row of derived.rows) {
      if (!workIds.has(row.work_id)) { workIds.add(row.work_id); grown = true; }
      if (row.administration_id && !administrations.has(row.administration_id)) { administrations.add(row.administration_id); derivedAdministrations.add(row.administration_id); grown = true; }
    }
  }
  const derivedEvidence = await client.query<{ id: string }>('SELECT id FROM exercise_evidences WHERE exercise_id = ANY($1::uuid[])', [[...derivedAdministrations]]);
  return { workIds: [...workIds], administrationIds: [...derivedAdministrations], evidenceIds: derivedEvidence.rows.map((row) => row.id) };
}

/** Removes the entries of a projection that carry the identity or the text of a deleted attachment, keeping the rest. */
function dropAttachmentCopies(value: unknown, attachmentIds: ReadonlySet<string>): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const kept: unknown[] = [];
    for (const entry of value) {
      const object = entry && typeof entry === 'object' ? entry as { attachmentId?: unknown; source?: { attachmentId?: unknown } } : null;
      if ((typeof entry === 'string' && attachmentIds.has(entry)) || (object && (attachmentIds.has(String(object.attachmentId)) || attachmentIds.has(String(object.source?.attachmentId))))) {
        changed = true;
        continue;
      }
      const next = dropAttachmentCopies(entry, attachmentIds);
      changed ||= next.changed;
      kept.push(next.value);
    }
    return { value: kept, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const entries = Object.entries(value).map(([key, entry]) => {
      const next = dropAttachmentCopies(entry, attachmentIds);
      changed ||= next.changed;
      return [key, next.value];
    });
    return { value: Object.fromEntries(entries), changed };
  }
  return { value, changed: false };
}

/**
 * Everything derived from the deleted attachments outside their own session: the attachment list and the passages
 * quoted in other sessions' messages, artifacts and pool items, in the stored state and in the public history.
 */
async function eraseAttachmentCopies(client: PoolClient, attachments: readonly ErasedAttachment[]): Promise<void> {
  if (attachments.length === 0) return;
  const ids = attachments.map((entry) => entry.id);
  const patterns = idPatterns(ids);
  const projectIds = [...new Set(attachments.map((entry) => entry.project_id))];
  const quotedPaths = attachments.map((entry) => JSON.stringify(entry.logical_path));
  const labels = attachments.map((entry) => `repository:${entry.logical_path}`);
  for (const table of ['tutor_entries', 'static_artifacts']) {
    await client.query(
      `UPDATE ${table} SET citations = COALESCE((SELECT jsonb_agg(citation) FROM jsonb_array_elements(citations) citation
                                                WHERE COALESCE(citation#>>'{source,attachmentId}', '') <> ALL($2::text[])), '[]'::jsonb)
       WHERE project_id = ANY($1::uuid[]) AND citations::text LIKE ANY($3::text[])`,
      [projectIds, ids, patterns],
    );
  }
  await client.query(
    `UPDATE tutor_turns SET read_sources = COALESCE((SELECT jsonb_agg(source) FROM jsonb_array_elements(read_sources) source
                                                    WHERE (source #>> '{}') <> ALL($2::text[])), '[]'::jsonb)
     WHERE project_id = ANY($1::uuid[]) AND jsonb_array_length(read_sources) > 0`,
    [projectIds, labels],
  );
  // Pool items prepared from the attachment, and any preparation whose generator or solver read it, go with it. A preparation still
  // open may hold the attachment in a request whose answer has not arrived: nothing of it names the attachment yet, and its late answer
  // would write the passage into the attempt (FINAL, review FIX4G16). A preparation reads the active attachments when its execution
  // starts, before its first model call: only one with a call started once the attachment existed can hold it, and only that one goes.
  const preparations = await client.query<{ work_id: string }>(
    `SELECT p.work_id FROM exercise_preparations p
     WHERE p.project_id = ANY($1::uuid[])
       AND ((p.completed_at IS NULL AND EXISTS (
               SELECT 1 FROM provider_attempts a, unnest($4::uuid[], $5::timestamptz[]) AS erased(project_id, sent_at)
               WHERE a.exercise_preparation_work_id = p.work_id AND erased.project_id = p.project_id AND a.started_at >= erased.sent_at))
         OR EXISTS (SELECT 1 FROM unnest($2::text[] || $3::text[]) needle
                   WHERE strpos(concat_ws(' ', p.draft::text, p.solver_input::text, p.solver_feedback::text, p.decision::text, p.final_item::text, p.provenance::text,
                                          (SELECT string_agg(a.raw_output::text, ' ') FROM provider_attempts a WHERE a.exercise_preparation_work_id = p.work_id)), needle) > 0))`,
    [projectIds, quotedPaths, ids, attachments.map((entry) => entry.project_id), attachments.map((entry) => entry.sent_at)],
  );
  const workIds = preparations.rows.map((row) => row.work_id);
  if (workIds.length > 0) {
    await client.query('DELETE FROM worker_executions WHERE work_id = ANY($1::uuid[])', [workIds]);
    await client.query('DELETE FROM provider_attempts WHERE work_id = ANY($1::uuid[]) OR exercise_preparation_work_id = ANY($1::uuid[])', [workIds]);
    await client.query('DELETE FROM work_items WHERE id = ANY($1::uuid[])', [workIds]);
  }
  const deleted = new Set(ids);
  const events = await client.query<{ event_id: string; data: unknown }>(
    'SELECT event_id, data FROM project_events WHERE project_id = ANY($1::uuid[]) AND data::text LIKE ANY($2::text[])',
    [projectIds, patterns],
  );
  for (const row of events.rows) {
    const cleaned = dropAttachmentCopies(row.data, deleted);
    if (cleaned.changed) await client.query('UPDATE project_events SET data = $2::jsonb WHERE event_id = $1', [row.event_id, JSON.stringify(cleaned.value)]);
  }
}

async function lockTarget(client: PoolClient, type: ErasureObjectType, id: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`mentat.erase.${type}.${id}`]);
}

async function existingDeletion(
  client: PoolClient,
  type: DeletionRegisterType,
  id: string,
): Promise<DeletionRow | null> {
  const result = await client.query<DeletionRow>(
    'SELECT id FROM deletion_events WHERE object_type = $1 AND object_id = $2',
    [type, id],
  );
  return result.rows[0] ?? null;
}

export async function recordDeletion(
  client: PoolClient,
  type: DeletionRegisterType,
  id: string,
  now: Date,
  existing: DeletionRow | null,
): Promise<DeletionRow> {
  if (existing) return existing;
  const eventId = randomUUID();
  const inserted = await client.query<DeletionRow>(
    `INSERT INTO deletion_events (id, object_type, object_id, occurred_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (object_type, object_id) DO NOTHING
     RETURNING id`,
    [eventId, type, id, now],
  );
  if (inserted.rows[0]) return inserted.rows[0];
  const replay = await existingDeletion(client, type, id);
  if (!replay) throw new Error('The deletion event could not be read after insertion.');
  return replay;
}

/**
 * Removes the `storico:` labels of the history readings from a projection: only the `sources` of a conversation's `reads` carry them.
 * Any other array that happens to hold such a string (an option of a question, a cell, a prediction) is the learner's or the Tutor's content, and stays.
 */
function dropHistoryLabels(value: unknown): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const entries = value.map((entry) => {
      const next = dropHistoryLabels(entry);
      changed ||= next.changed;
      return next.value;
    });
    return { value: entries, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const entries = Object.entries(value).map(([key, entry]) => {
      if (key === 'reads' && Array.isArray(entry)) {
        const reads = entry.map((read) => {
          const sources = (read as { sources?: unknown } | null)?.sources;
          if (!read || typeof read !== 'object' || !Array.isArray(sources)) return read;
          const kept = sources.filter((source) => !(typeof source === 'string' && source.startsWith(HISTORY_LABEL)));
          if (kept.length === sources.length) return read;
          changed = true;
          return { ...read, sources: kept };
        });
        return [key, reads];
      }
      const next = dropHistoryLabels(entry);
      changed ||= next.changed;
      return [key, next.value];
    });
    return { value: Object.fromEntries(entries), changed };
  }
  return { value, changed: false };
}

const HISTORY_LABEL = 'storico:';

/**
 * The Tutor's history tools announce a reading with a `storico:` label that can name another project: it is kept in the turn and copied into the
 * events that carry the conversation. After an erasure no turn and no event of the account keeps one. (The results the tools return are never stored.)
 */
async function eraseHistoryCopies(client: PoolClient, projectId: string): Promise<void> {
  // A result marked `history` in `confirmed_reads` is what the first version kept: nothing writes it any more, and none survives an erasure.
  await client.query(
    `UPDATE tutor_turns t
     SET read_sources = COALESCE((SELECT jsonb_agg(source) FROM jsonb_array_elements(t.read_sources) source WHERE source #>> '{}' NOT LIKE 'storico:%'), '[]'::jsonb),
         confirmed_reads = COALESCE((SELECT jsonb_agg(read) FROM jsonb_array_elements(t.confirmed_reads) read WHERE NOT (read ? 'history')), '[]'::jsonb)
     WHERE t.account_id = (SELECT account_id FROM projects WHERE id = $1)
       AND (t.read_sources::text LIKE '%storico:%' OR t.confirmed_reads::text LIKE '%"history"%')`,
    [projectId],
  );
  const events = await client.query<{ event_id: string; data: unknown }>(
    `SELECT event.event_id, event.data FROM project_events event JOIN projects p ON p.id = event.project_id
     WHERE p.account_id = (SELECT account_id FROM projects WHERE id = $1) AND event.data::text LIKE '%storico:%'`,
    [projectId],
  );
  for (const row of events.rows) {
    const cleaned = dropHistoryLabels(row.data);
    if (cleaned.changed) await client.query('UPDATE project_events SET data = $2::jsonb WHERE event_id = $1', [row.event_id, JSON.stringify(cleaned.value)]);
  }
}

async function eraseProject(
  client: PoolClient,
  projectId: string,
  now: Date,
): Promise<ErasureOutcome> {
  const existing = await existingDeletion(client, 'project', projectId);
  let project = await client.query<ProjectRow>('SELECT id FROM projects WHERE id = $1', [projectId]);
  if (project.rowCount === 0) return existing ? 'already_erased' : 'not_found';

  let sourceRows = await readProjectEventRows(client, projectId);
  let evidenceIds = await projectEvidenceIds(client, projectId);
  let linkedFacts = await readProjectLinkedFacts(client, projectId, sourceRows, evidenceIds);
  const lockedProjectIds = new Set<string>();
  while (true) {
    const nextProjectIds = [...new Set([projectId, ...linkedFacts.map((row) => row.project_id)])]
      .filter((id) => !lockedProjectIds.has(id))
      .sort();
    if (nextProjectIds.length > 0) {
      await lockProjects(client, nextProjectIds);
      for (const id of nextProjectIds) lockedProjectIds.add(id);
      project = await client.query<ProjectRow>('SELECT id FROM projects WHERE id = $1', [projectId]);
      if (project.rowCount === 0) return existing ? 'already_erased' : 'not_found';
      sourceRows = await readProjectEventRows(client, projectId);
      evidenceIds = await projectEvidenceIds(client, projectId);
      linkedFacts = await readProjectLinkedFacts(client, projectId, sourceRows, evidenceIds);
      continue;
    }

    linkedFacts = await readProjectLinkedFacts(client, projectId, sourceRows, evidenceIds, true);
    if (linkedFacts.every((row) => lockedProjectIds.has(row.project_id))) break;
  }

  const sessionIds = [...new Set(sourceRows.flatMap((row) => row.session_id ? [row.session_id] : []))];
  const references = [...new Set([
    ...referenceIds(sourceRows, projectId),
    ...evidenceIds,
    ...sessionIds,
  ])];
  const deletion = await recordDeletion(client, 'project', projectId, now, existing);
  for (const sessionId of sessionIds) {
    await recordDeletion(client, 'session', sessionId, now, await existingDeletion(client, 'session', sessionId));
  }

  const linkedEventIds = [...new Set(linkedFacts.map((row) => row.event_id))];
  const linkedProjectIds = [...new Set(linkedFacts.map((row) => row.project_id))].sort();
  await client.query(
    `UPDATE project_events
     SET event_type = 'project_support_deleted', schema_version = 1, session_id = NULL,
         occurred_at = $3, recorded_at = $3, caused_by = NULL,
         refs = jsonb_build_object('deletionId', $4::text),
         data = '{"status":"redacted"}'::jsonb, support_deleted = true
     WHERE event_id = ANY($1::uuid[])
       AND event_type <> ALL($5::text[])
       AND (
         (session_id IS NOT NULL AND session_id = ANY($2::uuid[]))
         OR starts_with(event_type, 'exercise_')
         OR starts_with(event_type, 'session_')
       )`,
    [linkedEventIds, sessionIds, now, deletion.id, historicalFactTypes],
  );
  await client.query(
    `UPDATE project_events
     SET session_id = NULL, caused_by = NULL,
         refs = (
           SELECT jsonb_object_agg(reference.key,
             CASE WHEN reference.value = ANY($3::text[]) THEN $4::text ELSE reference.value END)
           FROM jsonb_each_text(project_events.refs) reference
         ),
         support_deleted = true
     WHERE event_id = ANY($1::uuid[])
       AND NOT (
         event_type <> ALL($5::text[])
         AND (
           (session_id IS NOT NULL AND session_id = ANY($2::uuid[]))
           OR starts_with(event_type, 'exercise_')
           OR starts_with(event_type, 'session_')
         )
       )`,
    [linkedEventIds, sessionIds, references, deletion.id, historicalFactTypes],
  );
  await client.query(
    `UPDATE project_event_deliveries delivery
     SET event_type = event.event_type, refs = event.refs, recorded_at = event.recorded_at
     FROM project_events event
     WHERE event.event_id = ANY($1::uuid[])
       AND delivery.project_id = event.project_id AND delivery.seq = event.seq`,
    [linkedEventIds],
  );
  for (const linkedProjectId of linkedProjectIds) {
    await appendProjectEvent(client, {
      projectId: linkedProjectId,
      type: 'project_support_deleted',
      now,
      refs: { deletionId: deletion.id },
      data: { status: 'redacted' },
      supportDeleted: true,
    });
  }

  await client.query("UPDATE tutor_turns SET read_sources='[]'::jsonb, confirmed_reads='[]'::jsonb WHERE project_id=$1", [projectId]);
  await eraseHistoryCopies(client, projectId);
  await client.query('DELETE FROM context_summaries WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM context_summary_attempts WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM study_check_ins WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM study_preferences WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM waiting_practices WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM study_target_links WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM artifact_library_bindings WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM artifact_library_feedback WHERE project_id=$1', [projectId]);
  await client.query('DELETE FROM artifact_library WHERE source_project_id=$1', [projectId]);
  await client.query('DELETE FROM tutor_entries WHERE project_id=$1', [projectId]);
  await client.query(
    `UPDATE commands
     SET command_type = 'erased', payload = '{}'::jsonb, work_id = NULL, receipt = '{}'::jsonb
     WHERE project_id = $1`,
    [projectId],
  );
  await client.query(
    `DELETE FROM provider_attempts attempts
     USING work_items work
     WHERE attempts.work_id = work.id AND work.project_id = $1`,
    [projectId],
  );
  await client.query('DELETE FROM exercise_evidences WHERE project_id = $1', [projectId]);
  await client.query('DELETE FROM exercise_clarifications WHERE project_id = $1', [projectId]);
  await client.query('DELETE FROM target_memory_states WHERE project_id = $1', [projectId]);
  await client.query('DELETE FROM memory_snapshots WHERE project_id = $1', [projectId]);
  await client.query('DELETE FROM project_learning_cache WHERE project_id = $1', [projectId]);
  await client.query('DELETE FROM notebook_sources WHERE project_id = $1', [projectId]);
  // Deleting the work items takes the import rows with them (cascade): a running import's temporary copy (an interrupted worker left
  // it) stays findable here.
  await client.query(
    `INSERT INTO repository_import_leftovers (work_id)
     SELECT work_id FROM repository_imports WHERE project_id = $1 AND status = 'running'
     ON CONFLICT DO NOTHING`,
    [projectId],
  );
  await client.query('DELETE FROM work_items WHERE project_id = $1', [projectId]);
  await client.query('DELETE FROM object_lifecycle_events WHERE project_id = $1', [projectId]);
  await client.query(
    `DELETE FROM secret_credentials credential
     USING projects project
     WHERE project.id = $1 AND credential.owner_kind = 'account' AND credential.kind = 'git_token'
       AND credential.account_id = project.account_id
       AND (credential.source_id = project.id
         OR credential.source_id IN (SELECT id FROM repository_sources WHERE project_id = project.id))`,
    [projectId],
  );
  // The learner's review plans keep the need of every project for the metrics (V03): the erased project leaves them. Its reviews go
  // with the project (cascade).
  await client.query(
    `UPDATE review_plans
     SET need = COALESCE((SELECT jsonb_agg(entry.value ORDER BY entry.ordinality)
                          FROM jsonb_array_elements(need) WITH ORDINALITY AS entry(value, ordinality)
                          WHERE entry.value->>'projectId' <> $1), '[]'::jsonb)
     WHERE need @> jsonb_build_array(jsonb_build_object('projectId', $1::text))`,
    [projectId],
  );
  // V13: a return of another project keeps the concepts of a failed sample of this one first in its plans (V09): they leave it too. The
  // return's samples and distributed reviews of this project, and a return whose reference was this project, go with it (cascade).
  await client.query(
    `UPDATE review_reentry_distributions
     SET priority_concepts = COALESCE((SELECT jsonb_agg(entry.value ORDER BY entry.ordinality)
                                       FROM jsonb_array_elements(priority_concepts) WITH ORDINALITY AS entry(value, ordinality)
                                       WHERE entry.value->>'projectId' <> $1), '[]'::jsonb)
     WHERE priority_concepts @> jsonb_build_array(jsonb_build_object('projectId', $1::text))`,
    [projectId],
  );
  const removedProject = await client.query<{ account_id: string }>(
    'DELETE FROM projects WHERE id = $1 RETURNING account_id',
    [projectId],
  );
  const accountId = removedProject.rows[0]?.account_id;
  // The project cascade removed its attachments; now remove contents nothing else references.
  if (accountId) await deleteUnreferencedContents(client, accountId);
  // Telemetry copies of the project (I13, I14), then one deletion request to the collector for the Content copies it may hold (I16); the
  // Quality reports are aggregates of the instance, never named.
  await requestErasureTelemetryDeletion(client, await eraseContentCopies(client, { projectIds: [projectId], wholeProject: true, now }), now);
  await eraseQualityAggregates(client, { projectIds: [projectId], wholeProject: true, now });
  return existing ? 'already_erased' : 'erased';
}

/**
 * The collection of contents nothing references any more is serialised per account, whichever transaction runs it (the erasure of a project or a session,
 * the sweep of expired attachments): each one has already removed its own references but cannot see the ones another, still uncommitted, removed, so two
 * owners of the same bytes erased together would each keep the copy for the other. Every caller takes this lock FIRST, at its entry, before the project
 * locks and any write of rows the others also write: taken late it would close a cycle with them (a transaction holding a row waits for the lock, whose
 * holder waits for the row). The lock is held until the end of the transaction and is reentrant.
 */
export async function lockAccountContents(client: PoolClient, accountId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`mentat.contents.${accountId}`]);
}

/** The account a target of an erasure belongs to, read without locking; null when nothing of it is left (not found, or erased already). */
async function accountOfTarget(client: PoolClient, type: ErasureObjectType, id: string): Promise<string | null> {
  const found = type === 'project'
    ? await client.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])
    : await client.query<{ account_id: string }>(
      `SELECT p.account_id FROM projects p WHERE p.id = (SELECT project_id FROM learning_sessions WHERE id = $1)
          OR p.id = (SELECT project_id FROM project_events WHERE session_id = $1 LIMIT 1)`, [id]);
  return found.rows[0]?.account_id ?? null;
}

/** Deleting the owned content also removes its UTF-8 search projection and trigram index entries. */
export async function deleteUnreferencedContents(client: PoolClient, accountId: string): Promise<void> {
  // Already held by the callers from their entry; asked again here, in a statement of its own before the collection, so that the collection never runs
  // without it and, after waiting, reads what the others committed.
  await lockAccountContents(client, accountId);
  await client.query(
    `DELETE FROM repository_contents content
     WHERE content.account_id = $1
       AND NOT EXISTS (SELECT 1 FROM repository_snapshot_files file WHERE file.account_id = content.account_id AND file.digest = content.digest)
       AND NOT EXISTS (SELECT 1 FROM project_attachments attachment WHERE attachment.account_id = content.account_id AND attachment.digest = content.digest)`,
    [accountId],
  );
}

function eventIds(rows: readonly SessionFactRow[]): string[] {
  return [...new Set(rows.flatMap((row) => [row.event_id, ...(row.caused_by ? [row.caused_by] : [])]))];
}

/**
 * What the erased facts refer to. `previousSessionId` names the session a switch left, which is not data of the erased one: following it
 * would reach that session's own facts (a review fact names its session and its trial) and erase another session's evidence.
 */
function referenceIds(rows: readonly SessionFactRow[], sessionId: string): string[] {
  const ids = new Set([sessionId]);
  for (const row of rows) {
    for (const [key, value] of Object.entries(row.refs)) {
      if (key !== 'projectId' && key !== 'previousSessionId') ids.add(value);
    }
  }
  return [...ids];
}

function idsForReference(rows: readonly SessionFactRow[], key: string): string[] {
  return [...new Set(rows.flatMap((row) => Object.entries(row.refs)
    .filter(([reference]) => reference === key)
    .map(([, id]) => id)))];
}

async function evidenceIdsForExercises(
  client: PoolClient,
  rows: readonly SessionFactRow[],
): Promise<string[]> {
  const exerciseIds = idsForReference(rows, 'exerciseId');
  if (exerciseIds.length === 0) return [];
  const result = await client.query<{ id: string }>(
    'SELECT id FROM exercise_evidences WHERE exercise_id = ANY($1::uuid[])',
    [exerciseIds],
  );
  return result.rows.map((row) => row.id);
}

/**
 * Everything an event of the erased data can refer to. The administrations, evidences and preparations derived from the session are
 * included, so that their own events (in other sessions too) are found, redacted and delivered as erased together with the rest.
 */
async function sessionReferenceIds(
  client: PoolClient,
  rows: readonly SessionFactRow[],
  sessionId: string,
): Promise<string[]> {
  const quoting = await exercisesQuotingAttachments(client, await sessionAttachments(client, sessionId));
  const own = await client.query<{ id: string }>('SELECT id FROM exercise_administrations WHERE session_id = $1', [sessionId]);
  const derived = await derivedFromSession(client, sessionId, [...new Set([...idsForReference(rows, 'exerciseId'), ...own.rows.map((row) => row.id), ...quoting])], idsForReference(rows, 'workId'));
  return [...new Set([
    ...referenceIds(rows, sessionId),
    ...await evidenceIdsForExercises(client, rows),
    ...quoting,
    ...derived.administrationIds,
    ...derived.evidenceIds,
    ...derived.workIds,
  ])];
}

async function readSessionFacts(
  client: PoolClient,
  sessionId: string,
  commandIds: readonly string[] = [],
  referenceIdsToFind: readonly string[] = [],
  lockRows = false,
): Promise<SessionFactRow[]> {
  const result = await client.query<SessionFactRow>(
    `SELECT project_id, seq, event_id, event_type, session_id, caused_by, refs
     FROM project_events event
     WHERE event.session_id = $1
        OR event.caused_by = ANY($2::uuid[])
        OR EXISTS (
          SELECT 1 FROM jsonb_each_text(event.refs) reference
          WHERE reference.value = ANY($3::text[])
        )
     ORDER BY project_id, seq${lockRows ? ' FOR UPDATE' : ''}`,
    [sessionId, commandIds, referenceIdsToFind],
  );
  return result.rows;
}

async function readProjectEventRows(client: PoolClient, projectId: string): Promise<SessionFactRow[]> {
  const result = await client.query<SessionFactRow>(
    `SELECT project_id, seq, event_id, event_type, session_id, caused_by, refs
     FROM project_events WHERE project_id = $1 ORDER BY seq`,
    [projectId],
  );
  return result.rows;
}

async function projectEvidenceIds(client: PoolClient, projectId: string): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    'SELECT id FROM exercise_evidences WHERE project_id = $1',
    [projectId],
  );
  return result.rows.map((row) => row.id);
}

async function readProjectLinkedFacts(
  client: PoolClient,
  projectId: string,
  sourceRows: readonly SessionFactRow[],
  evidenceIds: readonly string[],
  lockRows = false,
): Promise<SessionFactRow[]> {
  const sessionIds = [...new Set(sourceRows.flatMap((row) => row.session_id ? [row.session_id] : []))];
  const references = [...new Set([
    ...referenceIds(sourceRows, projectId),
    ...evidenceIds,
    ...sessionIds,
  ])];
  const result = await client.query<SessionFactRow>(
    `SELECT project_id, seq, event_id, event_type, session_id, caused_by, refs
     FROM project_events event
     WHERE event.project_id <> $1
       AND (
         (event.session_id IS NOT NULL AND event.session_id = ANY($2::uuid[]))
         OR event.caused_by = ANY($3::uuid[])
         OR EXISTS (
           SELECT 1 FROM jsonb_each_text(event.refs) reference
           WHERE reference.value = ANY($4::text[])
         )
       )
     ORDER BY project_id, seq${lockRows ? ' FOR UPDATE' : ''}`,
    [projectId, sessionIds, eventIds(sourceRows), references],
  );
  return result.rows;
}

async function lockProjects(client: PoolClient, projectIds: readonly string[]): Promise<void> {
  if (projectIds.length === 0) return;
  await client.query(
    'SELECT id FROM projects WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [projectIds],
  );
}

async function eraseSession(
  client: PoolClient,
  sessionId: string,
  now: Date,
): Promise<ErasureOutcome> {
  const existing = await existingDeletion(client, 'session', sessionId);
  const learningSession = await client.query<{ project_id: string }>(
    'SELECT project_id FROM learning_sessions WHERE id = $1',
    [sessionId],
  );
  const learningProjectId = learningSession.rows[0]?.project_id;
  const source = await client.query<SessionFactRow>(
    `SELECT project_id, seq, event_id, event_type, session_id, caused_by, refs
     FROM project_events WHERE session_id = $1 ORDER BY project_id, seq`,
    [sessionId],
  );
  if (source.rows.length === 0 && !learningProjectId) return (await existingDeletion(client, 'session', sessionId)) ? 'already_erased' : 'not_found';

  const sourceRows = source.rows;
  let affected = await readSessionFacts(
    client,
    sessionId,
    eventIds(sourceRows),
    await sessionReferenceIds(client, sourceRows, sessionId),
  );
  const lockedProjectIds = new Set<string>();
  while (true) {
    const nextProjectIds = [...new Set([...affected.map((row) => row.project_id), ...(learningProjectId ? [learningProjectId] : [])])]
      .filter((id) => !lockedProjectIds.has(id))
      .sort();
    if (nextProjectIds.length === 0) break;
    await lockProjects(client, nextProjectIds);
    for (const id of nextProjectIds) lockedProjectIds.add(id);
    const latestSource = await client.query<SessionFactRow>(
      `SELECT project_id, seq, event_id, event_type, session_id, caused_by, refs
       FROM project_events WHERE session_id = $1 ORDER BY project_id, seq`,
      [sessionId],
    );
    affected = await readSessionFacts(
      client,
      sessionId,
      eventIds(latestSource.rows),
      await sessionReferenceIds(client, latestSource.rows, sessionId),
    );
  }

  const latestSource = await client.query<SessionFactRow>(
    `SELECT project_id, seq, event_id, event_type, session_id, caused_by, refs
     FROM project_events WHERE session_id = $1 ORDER BY project_id, seq`,
    [sessionId],
  );
  if (latestSource.rows.length === 0 && !learningProjectId) return (await existingDeletion(client, 'session', sessionId)) ? 'already_erased' : 'not_found';
  affected = await readSessionFacts(
    client,
    sessionId,
    eventIds(latestSource.rows),
    await sessionReferenceIds(client, latestSource.rows, sessionId),
    true,
  );
  const finalReferences = referenceIds(affected, sessionId);

  const deletion = await recordDeletion(client, 'session', sessionId, now, existing);
  const projectIds = [...new Set([...affected.map((row) => row.project_id), ...(learningProjectId ? [learningProjectId] : [])])].sort();
  const affectedEventIds = [...new Set(affected.map((row) => row.event_id))];
  // Collected first: deleting the exercises cascades to the return turns and their entries, which own the messages (and so the attachments) they took over.
  const erasedAttachments = await sessionAttachments(client, sessionId);
  const erasedMessages = await client.query<{ text: string }>("SELECT text FROM tutor_entries WHERE session_id=$1 AND author='learner'", [sessionId]);
  const sessionExercises = await client.query<{ id: string }>(
    'SELECT id FROM exercise_administrations WHERE session_id = $1',
    [sessionId],
  );
  const baseExerciseIds = [...new Set([
    ...idsForReference(affected, 'exerciseId'),
    ...sessionExercises.rows.map((row) => row.id),
    ...await exercisesQuotingAttachments(client, erasedAttachments),
  ])];
  const derivedPreparations = await derivedFromSession(client, sessionId, baseExerciseIds, idsForReference(affected, 'workId'));
  const exerciseIds = [...new Set([...baseExerciseIds, ...derivedPreparations.administrationIds])];
  const requestedPreparations = await client.query<{ work_id: string }>('SELECT work_id FROM exercise_preparations WHERE administration_request->>\'sessionId\'=$1', [sessionId]);
  const workIds = [...new Set([...idsForReference(affected, 'workId'), ...requestedPreparations.rows.map((row) => row.work_id), ...derivedPreparations.workIds])];
  const evaluationRunIds = idsForReference(affected, 'evaluationRunId');
  const affectedCommandIds = [...new Set(affected.flatMap((row) => row.caused_by ? [row.caused_by] : []))];
  const erasedEvidence = await client.query<{ id: string }>(
    `SELECT id FROM exercise_evidences WHERE exercise_id = ANY($1::uuid[])
     UNION SELECT c.id FROM study_credits c JOIN exercise_evidences e ON e.id=c.evidence_id WHERE e.exercise_id=ANY($1::uuid[])`,
    [exerciseIds],
  );
  await redactLearningConcessions(client, projectIds, erasedEvidence.rows.map((row) => row.id));
  const deletedEvidenceIds = erasedEvidence.rows.map((row) => row.id);
  if (deletedEvidenceIds.length > 0) {
    await client.query(`DELETE FROM memory_snapshots WHERE project_id = ANY($1::uuid[])
      AND (memory::text LIKE ANY($2::text[]) OR learning::text LIKE ANY($2::text[]))`, [projectIds, deletedEvidenceIds.map((id) => `%${id}%`)]);
  }
  // Snapshots copy the exercises and answers whether or not an evidence was ever produced (a failed evaluation
  // leaves only the answer): copies are found by exercise and by evidence references alike.
  if (exerciseIds.length > 0) {
    const snapshots = await client.query<{ event_id: string; data: unknown }>(
      `SELECT event_id, data FROM project_events WHERE project_id = ANY($1::uuid[])
       AND (data::text LIKE ANY($2::text[]) OR data::text LIKE ANY($3::text[]))`,
      [projectIds, deletedEvidenceIds.map((id) => `%${id}%`), exerciseIds.map((id) => `%${id}%`)],
    );
    for (const row of snapshots.rows) {
      const filtered = eraseExerciseProjections(row.data, new Set(exerciseIds), new Set(deletedEvidenceIds));
      const redacted = redactEvidenceReferences(filtered, new Set(deletedEvidenceIds));
      await client.query('UPDATE project_events SET data = $2::jsonb WHERE event_id = $1', [row.event_id, JSON.stringify(redacted.value)]);
    }
    // E18: the stop sign of a target stays, but a contestation of an erased exercise keeps neither its reason nor its exercise.
    const erased = new Set(exerciseIds);
    const reviews = await client.query<{ project_id: string; target_id: string; target_revision: string; level: number; chain: { itemId: string; exerciseId?: string; reason?: string | null; retiredAt: string; supportDeleted?: boolean }[] }>(
      'SELECT project_id, target_id, target_revision, level, chain FROM target_reviews WHERE project_id = ANY($1::uuid[]) AND chain::text LIKE ANY($2::text[])',
      [projectIds, exerciseIds.map((id) => `%${id}%`)]);
    for (const review of reviews.rows) {
      const chain = review.chain.map((entry) => entry.exerciseId && erased.has(entry.exerciseId)
        ? { itemId: entry.itemId, reason: null, retiredAt: entry.retiredAt, supportDeleted: true } : entry);
      await client.query('UPDATE target_reviews SET chain = $5::jsonb WHERE project_id = $1 AND target_id = $2 AND target_revision = $3 AND level = $4',
        [review.project_id, review.target_id, review.target_revision, review.level, JSON.stringify(chain)]);
    }
  }

  const workRows = await client.query<{ id: string }>(
    // Artifact jobs use their own command IDs; session erasure must include them explicitly.
    `SELECT id FROM work_items
     WHERE project_id = ANY($1::uuid[])
       AND (id = ANY($2::uuid[]) OR command_id = ANY($3::uuid[]) OR exercise_id = ANY($4::uuid[]) OR id IN (SELECT work_id FROM static_artifacts WHERE session_id=$5))`,
    [projectIds, workIds, affectedCommandIds, exerciseIds, sessionId],
  );
  const allWorkIds = [...new Set([...workIds, ...workRows.rows.map((row) => row.id)])];
  await client.query('DELETE FROM worker_executions WHERE work_id = ANY($1::uuid[]) OR cycle_id = ANY($2::uuid[])', [allWorkIds, evaluationRunIds]);
  await client.query(
    `DELETE FROM provider_attempts
     WHERE work_id = ANY($1::uuid[]) OR evaluation_run_id = ANY($2::uuid[])`,
    [allWorkIds, evaluationRunIds],
  );
  await client.query(
    'DELETE FROM exercise_evidences WHERE exercise_id = ANY($1::uuid[])',
    [exerciseIds],
  );
  // A receipt can name the session without a fact of its own: a second tab that started the same review got its IDs back (V03).
  const erasedReviewIds = (await client.query<{ id: string }>('SELECT id FROM reviews WHERE session_id = $1', [sessionId])).rows.map((row) => row.id);
  await client.query(
    `UPDATE commands
     SET command_type = 'erased', payload = '{}'::jsonb, work_id = NULL, receipt = '{}'::jsonb
     WHERE project_id = ANY($1::uuid[]) AND (command_id = ANY($2::uuid[])
       OR EXISTS (SELECT 1 FROM jsonb_each_text(CASE WHEN jsonb_typeof(receipt->'refs') = 'object' THEN receipt->'refs' ELSE '{}'::jsonb END) reference
                  WHERE reference.value = ANY($3::text[])))`,
    [projectIds, affectedCommandIds, [sessionId, ...erasedReviewIds]],
  );
  // Project snapshots copy the project's review (V03): the review of this session goes from them, and one it interrupted no longer offers it.
  await client.query(
    `UPDATE project_events SET data = data - 'review'
     WHERE project_id = ANY($1::uuid[]) AND data#>>'{review,sessionId}' = $2`,
    [projectIds, sessionId],
  );
  await client.query(
    `UPDATE project_events SET data = jsonb_set(data, '{review,resumeSession}', 'null'::jsonb)
     WHERE project_id = ANY($1::uuid[]) AND data#>>'{review,resumeSession,sessionId}' = $2`,
    [projectIds, sessionId],
  );
  await client.query(
    `DELETE FROM work_items
     WHERE project_id = ANY($1::uuid[])
       AND (id = ANY($2::uuid[]) OR command_id = ANY($3::uuid[]) OR exercise_id = ANY($4::uuid[]))`,
    [projectIds, allWorkIds, affectedCommandIds, exerciseIds],
  );
  await client.query('DELETE FROM exercise_clarifications WHERE exercise_id = ANY($1::uuid[])', [exerciseIds]);
  await client.query(
    'DELETE FROM exercise_administrations WHERE project_id = ANY($1::uuid[]) AND id = ANY($2::uuid[])',
    [projectIds, exerciseIds],
  );
  await client.query('DELETE FROM notebook_links WHERE turn_id IN (SELECT id FROM tutor_turns WHERE session_id = $1)', [sessionId]);
  await client.query("UPDATE tutor_turns SET read_sources='[]'::jsonb WHERE session_id=$1", [sessionId]);
  // Erase queued text and ask-answer links as well as already delivered conversation entries.
  // Attachments sent with this session's messages are learner content of the session: erase them too,
  // with every copy of their identity, text and passages that other sessions, pools and snapshots hold.
  await client.query('DELETE FROM project_attachments WHERE id = ANY($1::uuid[])', [erasedAttachments.map((entry) => entry.id)]);
  await eraseAttachmentCopies(client, erasedAttachments);
  const attachmentAccount = await client.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = ANY($1::uuid[]) LIMIT 1', [erasedAttachments.map((entry) => entry.project_id)]);
  if (attachmentAccount.rows[0]) await deleteUnreferencedContents(client, attachmentAccount.rows[0].account_id);
  // Summaries are copies of the conversation. Those of this session and those built from its entries go; so does every chat
  // summary of the affected projects, which merges all sessions: the next call generates a new one from what remains in the log.
  await client.query(
    `DELETE FROM context_summaries
     WHERE project_id = ANY($1::uuid[])
       AND (kind = 'chat' OR session_id = $2 OR source_entry_ids && COALESCE((SELECT array_agg(id) FROM tutor_entries WHERE session_id = $2), '{}'::uuid[]))`,
    [projectIds, sessionId],
  );
  await eraseSelectionCopies(client, projectIds, new Set(deletedEvidenceIds), erasedMessages.rows.map((row) => row.text));
  await eraseReusedArtifactCopies(client, sessionId, projectIds);
  // Erase the author's snapshots, including pending and historical ones, not previously delivered projects.
  await client.query(`DELETE FROM path_releases r USING learning_paths l
    WHERE r.path_id=l.id AND l.source_project_id=ANY($1::uuid[]) AND $2=ANY(r.source_sessions)`, [projectIds, sessionId]);
  await client.query('DELETE FROM coding_workspaces WHERE session_id=$1', [sessionId]);
  await client.query("DELETE FROM commands WHERE project_id=ANY($1::uuid[]) AND command_type='save_code_workspace' AND payload->>'sessionId'=$2", [projectIds, sessionId]);
  await client.query('DELETE FROM study_check_ins WHERE session_id=$1', [sessionId]);
  await client.query('DELETE FROM waiting_practices WHERE session_id=$1', [sessionId]);
  await client.query("DELETE FROM commands WHERE project_id=ANY($1::uuid[]) AND command_type IN ('waiting_practice','set_study_coach') AND payload->>'sessionId'=$2", [projectIds, sessionId]);
  await client.query('DELETE FROM tutor_entries WHERE session_id=$1', [sessionId]);
  // Confirmed node reads can copy evidence from the erased session into another turn.
  await client.query("UPDATE tutor_turns SET confirmed_reads='[]'::jsonb WHERE project_id=ANY($1::uuid[])", [projectIds]);
  await eraseHistoryCopies(client, projectIds[0]!);
  // A review session's review is its projection, which planned items it reached and how they ended (V03): it goes with the session.
  await client.query('DELETE FROM reviews WHERE session_id = $1', [sessionId]);
  // The session cascade deletes provider outputs and tutor/artifact citations; session facts erase their public copies.
  const removedSessions = await client.query<{ project_id: string }>(
    'DELETE FROM learning_sessions WHERE id = $1 RETURNING project_id',
    [sessionId],
  );
  for (const session of removedSessions.rows) {
    await client.query(
      'UPDATE projects SET activation_version = activation_version + 1 WHERE id = $1',
      [session.project_id],
    );
  }
  // Telemetry copies of what the session erasure removed (I13): withdrawn, or reduced to what a deletion request needs, and one deletion
  // request to the collector for those it may hold (I16); Quality aggregates the same locally (I14), never named.
  await requestErasureTelemetryDeletion(client, await eraseContentCopies(client, { projectIds, wholeProject: false, now }), now);
  await eraseQualityAggregates(client, { projectIds, wholeProject: false, now });
  // Later switches can contain a snapshot of this session without referencing it.
  await client.query(
    `UPDATE project_events
     SET data = jsonb_set(data, '{sessions}',
       COALESCE((SELECT jsonb_agg(entry.value ORDER BY entry.ordinality)
                 FROM jsonb_array_elements(data->'sessions') WITH ORDINALITY AS entry(value, ordinality)
                 WHERE entry.value->>'sessionId' <> $2), '[]'::jsonb))
     WHERE project_id = ANY($1::uuid[]) AND event_type = 'session_switched'
       AND jsonb_typeof(data->'sessions') = 'array'
       AND data->'sessions' @> jsonb_build_array(jsonb_build_object('sessionId', $2::text))`,
    [projectIds, sessionId],
  );
  // A review that interrupted this session offered «Riprendi la sessione» on it (V03): its facts no longer name it.
  await client.query(
    `UPDATE project_events SET data = jsonb_set(data, '{resumeSession}', 'null'::jsonb)
     WHERE project_id = ANY($1::uuid[]) AND event_type IN ('review_started', 'review_advanced', 'review_completed')
       AND data#>>'{resumeSession,sessionId}' = $2`,
    [projectIds, sessionId],
  );
  // A continuation chosen after this session named it as its parent (V04): the facts of the continuation, which survives, no longer do.
  await client.query(
    `UPDATE project_events SET data = data - 'parentSessionId'
     WHERE project_id = ANY($1::uuid[]) AND event_type IN ('review_session_started', 'review_continuation_started')
       AND data->>'parentSessionId' = $2`,
    [projectIds, sessionId],
  );
  await client.query(
    `UPDATE project_events SET data = data - 'conversation'
     WHERE project_id = ANY($1::uuid[]) AND data->'conversation'->>'sessionId' = $2`,
    [projectIds, sessionId],
  );
  await client.query(
    `UPDATE project_events SET data = jsonb_build_object('sessionId', NULL, 'status', 'idle', 'entries', '[]'::jsonb)
     WHERE project_id = ANY($1::uuid[]) AND event_type = 'conversation_updated' AND data->>'sessionId' = $2`,
    [projectIds, sessionId],
  );
  // Project snapshot facts can also contain activities from the erased session.
  await client.query(
    `UPDATE project_events
     SET data = jsonb_set(
       jsonb_set(data, '{focus,sessions}',
         COALESCE((SELECT jsonb_agg(entry.value ORDER BY entry.ordinality)
                   FROM jsonb_array_elements(data#>'{focus,sessions}') WITH ORDINALITY AS entry(value, ordinality)
                   WHERE entry.value->>'sessionId' <> $2), '[]'::jsonb)),
       '{focus,activeSessionId}',
       CASE WHEN data#>>'{focus,activeSessionId}' = $2 THEN 'null'::jsonb ELSE data#>'{focus,activeSessionId}' END)
     WHERE project_id = ANY($1::uuid[])
       AND jsonb_typeof(data#>'{focus,sessions}') = 'array'
       AND data#>'{focus,sessions}' @> jsonb_build_array(jsonb_build_object('sessionId', $2::text))`,
    [projectIds, sessionId],
  );

  // A preparation booked by this session named it while it was pending (H07).
  await client.query(
    `UPDATE project_events
     SET data = jsonb_set(data, '{exercisePreparations}',
       (SELECT jsonb_agg(CASE WHEN entry.value->>'pendingSessionId' = $2 THEN entry.value - 'pendingSessionId' ELSE entry.value END ORDER BY entry.ordinality)
        FROM jsonb_array_elements(data->'exercisePreparations') WITH ORDINALITY AS entry(value, ordinality)))
     WHERE project_id = ANY($1::uuid[])
       AND jsonb_typeof(data->'exercisePreparations') = 'array'
       AND data->'exercisePreparations' @> jsonb_build_array(jsonb_build_object('pendingSessionId', $2::text))`,
    [projectIds, sessionId],
  );

  await client.query(
    `UPDATE project_events
     SET event_type = 'session_support_deleted', schema_version = 1, session_id = NULL,
         occurred_at = $3, recorded_at = $3, caused_by = NULL,
         refs = jsonb_build_object('deletionId', $4::text),
         data = '{"status":"redacted"}'::jsonb, support_deleted = true
     WHERE event_id = ANY($1::uuid[])
       AND event_type <> ALL($5::text[])
       AND (session_id IS NOT DISTINCT FROM $2 OR starts_with(event_type, 'exercise_') OR starts_with(event_type, 'session_'))`,
    [affectedEventIds, sessionId, now, deletion.id, historicalFactTypes],
  );
  // A fact of another session stays tied to it, so that the erasure of that session still finds it.
  await client.query(
    `UPDATE project_events
     SET session_id = NULLIF(session_id, $2), caused_by = NULL,
         refs = (
           SELECT jsonb_object_agg(reference.key,
             CASE WHEN reference.value = ANY($3::text[]) THEN $4::text ELSE reference.value END)
           FROM jsonb_each_text(project_events.refs) reference
         ),
         support_deleted = true
     WHERE event_id = ANY($1::uuid[])
       AND NOT (
         event_type <> ALL($5::text[])
         AND (session_id IS NOT DISTINCT FROM $2 OR starts_with(event_type, 'exercise_') OR starts_with(event_type, 'session_'))
       )`,
    [affectedEventIds, sessionId, finalReferences, deletion.id, historicalFactTypes],
  );
  await client.query(
    `UPDATE project_event_deliveries delivery
     SET event_type = event.event_type, refs = event.refs, recorded_at = event.recorded_at
     FROM project_events event
     WHERE event.event_id = ANY($1::uuid[])
       AND delivery.project_id = event.project_id AND delivery.seq = event.seq`,
    [affectedEventIds],
  );

  for (const projectId of projectIds) {
    const event = await appendProjectEvent(client, {
      projectId,
      type: 'session_support_deleted',
      now,
      refs: { deletionId: deletion.id },
      data: { status: 'redacted' },
      supportDeleted: true,
    });
    await rebuildErasedMemory(client, projectId, event.eventId, event.seq, now);
  }
  return existing ? 'already_erased' : 'erased';
}

export async function eraseTargetedObject(
  pool: Pool,
  input: { readonly objectType: ErasureObjectType; readonly objectId: string; readonly now: Date },
): Promise<ErasureOutcome> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockTarget(client, input.objectType, input.objectId);
    const account = await accountOfTarget(client, input.objectType, input.objectId);
    if (account) await lockAccountContents(client, account);
    const outcome = input.objectType === 'project'
      ? await eraseProject(client, input.objectId, input.now)
      : await eraseSession(client, input.objectId, input.now);
    // A personal export made or being made before this erasure holds copies of what it erased: no longer downloadable (F22).
    if (account) await withdrawAccountDataExports(client, account, input.now);
    // Invalidate transient diagnostic copies in every API process, in this deletion's commit.
    await client.query("SELECT pg_notify('mentat_diagnostics_invalidated', '')");
    await client.query('COMMIT');
    return outcome;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
