import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { getCurrentProviderDisclosure } from './provider-disclosures';
import { concludedRunTrial } from './abandoned-trial';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { recordStudyActivity, sessionTargetIds } from './study-activity';
import { accountNow } from './test-qa';
import { EXERCISE_REQUEST_MESSAGE, HINT_REQUEST_MESSAGE, SOCRATIC_NODE_MESSAGE, isCriticFocus, isTutorTopic, notebookQuestion, type CodeCitation, type Conversation, type CriticFocus, type IsolatedTutorChoice, type NotebookPassage, type RephraseTutorEntryRequest, type StudyActivity, type TeachBackRequest, type TutorPluginCall, type WebResource, type WebSearchIssue } from '@mentat/contract';
import type { ExampleView, RevealExampleRequest, TutorExample } from '@mentat/contract';
import { exampleView, revealPhase } from './worked-example';
import { DEFAULT_ATTACHMENT_LIMITS, isExplicitSessionChangeRequest, REPHRASE_LABELS, STUDY_STRATEGIES, type AcceptedAttachment, type AttachmentLimits, type RephraseChoice } from '@mentat/engine';
import { decideProjectAttachments, storeMessageAttachments, type AttachmentFile } from './attachments';
import { isArchivedNode } from './learning-progress';
import { createRepositoryReader } from './repository-tools';
import { reviewTrialOpen } from './review-explain-again';
import { ARTIFACT_CONTENT_VERSION } from './tutor-artifact-reuse';
import { artifactDataView, ARTIFACT_DATA_COLUMNS, ARTIFACT_DATA_REFRESH_JOIN, type ArtifactDataColumns } from './artifact-data';
import { ARTIFACT_NOTES, interactiveChartNote, predictionSummary, resumptionLabel } from './model-read-texts';
import { linkNotebookPassage, notebookQuote } from './notebook';
import { practiceConflict } from './practice-visibility';

type Queryable = Pool | PoolClient;

/**
 * A learner message a turn takes (`readTakenMessages`). `reply_to_entry_id`: the entry it replies to (the «Rispondi» of the chat, or the
 * latest question it followed); `rephrase_of`: the Tutor entry a «Riformula» choice redoes; `explain_again`: a «Spiegami di nuovo questo».
 * `canRequestMove`: false for a guided choice, a passage of the notebook or a message written before the current section.
 */
export type TakenMessage = { id: string; seq: number; text: string; reply_to_entry_id: string | null; rephrase_of: string | null; explain_again: boolean; from_notebook: boolean; canRequestMove: boolean };

/** What the learner wrote: neither a passage sent from the notebook nor a «Riformula» choice carries a request or a claim. */
export function ownWords(taken: readonly TakenMessage[]): TakenMessage[] {
  return taken.filter((message) => !message.from_notebook && message.rephrase_of === null);
}

/**
 * TUTOR12: the learner messages a turn takes, by delivery, not by their place in the chat: those delivered to it (`turn_id`; a message
 * queued behind a running turn is delivered to the next one, whatever its seq), and, for a retry or the next message after a failure,
 * those of a failed turn that no completed turn of the chat and no change of node followed. Turns are in the order they took their
 * messages (`ordinal`); a change of node follows the failed turn when it comes after the turn's last event, its failure. A message an
 * earlier completed turn took belongs to that turn. Exclude the current turn from the barrier: it is marked completed before
 * its exercise is administered, in the same transaction.
 */
export async function readTakenMessages(db: Queryable, sessionId: string, turnId: string): Promise<TakenMessage[]> {
  const taken = await db.query<TakenMessage>(
    `SELECT e.id, e.seq, e.text, e.reply_to_entry_id, e.rephrase_of, e.explain_again IS NOT NULL AS explain_again, e.from_notebook,
            NOT e.reply_confirmed AND NOT e.from_notebook AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=e.session_id AND c.seq>e.seq) AS "canRequestMove"
     FROM tutor_study_entries e JOIN tutor_turns t ON t.id = e.turn_id
     WHERE e.session_id = $1 AND e.author = 'learner' AND e.delivery_status = 'delivered' AND e.teach_back IS NULL
       AND (t.id = $2 OR (t.status = 'failed'
         AND NOT EXISTS (SELECT 1 FROM tutor_study_turns c WHERE c.session_id = $1 AND c.status = 'completed' AND c.ordinal > t.ordinal AND c.id <> $2)
         AND NOT EXISTS (SELECT 1 FROM tutor_node_changes n WHERE n.session_id = $1
           AND n.seq > (SELECT max(ev.seq) FROM project_events ev WHERE ev.project_id = t.project_id AND ev.refs->>'turnId' = t.id::text))))
     ORDER BY e.seq`, [sessionId, turnId]);
  return taken.rows.map((row) => ({ ...row, seq: Number(row.seq) }));
}

/** Identity of the target a learner asked to hear again; persisted with the learner message, never content. */
export interface ExplainAgainIntent { readonly targetId: string; readonly targetRevision: string; readonly level: 1 | 2 | 3 }

export type RephraseRequest = Readonly<Pick<RephraseTutorEntryRequest, 'entryId' | 'choice' | 'topic' | 'guided'>>;

interface LearnerMessageIntents {
  explain_again: ExplainAgainIntent | null;
  rephrase_of: string | null;
  rephrase_choice: RephraseChoice | null;
  original: string | null;
  rephrase_withdrawn: boolean;
  example_entry_id: string | null;
}

/**
 * The latest message the Tutor has taken in hand, when no Tutor answer has followed it yet. A message queued behind an active turn is
 * not in hand until a turn takes it over, and it is written before the answer of the turn it waited for: it is answered only by an
 * answer of the turn that took it over (or of a later one, a retry), never by that preceding answer. A failed attempt answers nothing. A stop or a move to another section withdraws a rephrasing.
 */
async function readUnansweredLearnerMessage(client: Queryable, sessionId: string): Promise<LearnerMessageIntents | null> {
  const latest = await client.query<LearnerMessageIntents & { answered: boolean }>(
    `SELECT message.explain_again, message.rephrase_of, message.rephrase_choice, message.original, origin.example_entry_id, EXISTS (
       SELECT 1 FROM tutor_entries t JOIN tutor_turns answering ON answering.id=t.turn_id JOIN tutor_turns taking ON taking.id=message.turn_id
       WHERE t.session_id=$1 AND t.author='tutor' AND NOT t.interrupted AND answering.ordinal >= taking.ordinal) AS answered,
     CASE WHEN message.rephrase_of IS NOT NULL THEN
       EXISTS (SELECT 1 FROM tutor_turns stopped JOIN tutor_turns taking ON taking.id=message.turn_id
         WHERE stopped.session_id=$1 AND stopped.stopped_by_learner AND stopped.ordinal >= taking.ordinal)
       OR EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=$1 AND c.seq > message.seq)
     ELSE false END AS rephrase_withdrawn
     FROM (SELECT e.seq, e.explain_again, e.rephrase_of, e.rephrase_choice, e.turn_id, o.text AS original FROM tutor_entries e LEFT JOIN tutor_entries o ON o.id=e.rephrase_of
       WHERE e.session_id=$1 AND e.author='learner' AND e.delivery_status='delivered' ORDER BY e.seq DESC LIMIT 1) message
     JOIN tutor_turns origin ON origin.id=message.turn_id`, [sessionId]);
  const row = latest.rows[0];
  if (!row || row.answered) return null;
  return row;
}

/** The turn answering the latest learner message is explanation-only when that message chose «Spiegami di nuovo questo». */
export async function readExplainAgainIntent(client: Queryable, sessionId: string): Promise<ExplainAgainIntent | null> {
  return (await readUnansweredLearnerMessage(client, sessionId))?.explain_again ?? null;
}

/**
 * The turn answering the latest learner message is a rephrasing when that message is a «Riformula» choice; a retry is still one. A
 * withdrawn choice (stopped by the learner, or written in an earlier section) is not, and no older choice takes its place.
 */
export async function readRephraseIntent(client: Queryable, sessionId: string, exampleEntryId: string | null): Promise<(RephraseRequest & { originalText: string }) | null> {
  const message = await readUnansweredLearnerMessage(client, sessionId);
  if (!message?.rephrase_of || !message.rephrase_choice || message.rephrase_withdrawn || message.example_entry_id !== exampleEntryId) return null;
  return { entryId: message.rephrase_of, choice: message.rephrase_choice, originalText: message.original ?? '' };
}

/**
 * The «Riformula» choices of the learner in the last `windowDays` days before `now` (all the learner's projects), counted by the code
 * and passed to the Tutor. A choice stays counted for as long as its entry exists: erasing a session or project removes it.
 */
export async function readRephraseCounts(client: Queryable, accountId: string, now: Date, windowDays: number): Promise<Partial<Record<RephraseChoice, number>>> {
  const since = new Date(now.getTime() - windowDays * 86_400_000);
  const counted = await client.query<{ choice: RephraseChoice; count: string }>(
    `SELECT e.rephrase_choice AS choice, count(*) AS count FROM tutor_study_entries e JOIN learning_sessions s ON s.id=e.session_id
     WHERE s.account_id=$1 AND e.rephrase_choice IS NOT NULL AND e.rephrase_at > $2 AND e.rephrase_at <= $3 GROUP BY e.rephrase_choice`, [accountId, since, now]);
  return Object.fromEntries(counted.rows.map((row) => [row.choice, Number(row.count)]));
}

/** Entries of the log a snapshot or an event carries: the latest ones; older entries are read page by page with `before`. */
export const CONVERSATION_PAGE_ENTRIES = 50;

/**
 * A question stays current until a later Tutor message, a Teach Back submission, a resumption, a node change or
 * deactivation of the session. A confirmed answer closes it even if the conversation moves on again.
 */
const OPEN_QUESTION = `a.author = 'tutor' AND (a.action = 'ask' OR a.question IS NOT NULL) AND NOT a.interrupted
  AND NOT EXISTS (SELECT 1 FROM tutor_entries r WHERE r.reply_to_entry_id = a.id AND r.reply_confirmed)
  AND (s.status <> 'active'
    OR EXISTS (SELECT 1 FROM tutor_resumptions u WHERE u.session_id = a.session_id AND u.seq > a.seq)
    OR EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id = a.session_id AND c.seq > a.seq)
    OR EXISTS (SELECT 1 FROM tutor_entries t WHERE t.session_id = a.session_id AND t.seq > a.seq AND NOT t.interrupted
      AND (t.author = 'tutor' OR t.teach_back IS NOT NULL))
    OR EXISTS (SELECT 1 FROM project_events e WHERE e.project_id=a.project_id AND e.session_id=a.session_id
      AND e.event_type IN ('next_node_requested', 'next_step_proposed') AND e.seq > a.seq))`;

/** The open questions of one session, in the order they were asked: what the closure card lists as «le ritrovi la prossima volta». */
export async function readOpenQuestions(client: Queryable, sessionId: string): Promise<{ entryId: string; text: string }[]> {
  const open = await client.query<{ id: string; text: string }>(
    `SELECT a.id, COALESCE(a.question, a.text) AS text FROM tutor_entries a JOIN learning_sessions s ON s.id = a.session_id
     WHERE a.session_id = $1 AND ${OPEN_QUESTION} ORDER BY a.seq`, [sessionId]);
  return open.rows.map((row) => ({ entryId: row.id, text: row.text }));
}

/** What of the log to read: all of it (the Tutor's own context), or one page of it, ending before the entry with sequence `before`. */
export type ConversationWindow = 'all' | { readonly before?: number; readonly limit?: number; readonly includeLabFiles?: boolean };

function sectionTurn(session: string): string {
  return `t.session_id = ${session}
    AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id = t.session_id AND c.turn_id = t.id)
    AND (t.status IN ('accepted', 'running') OR COALESCE((SELECT max(event.seq) FROM project_events event WHERE event.project_id=t.project_id AND event.refs->>'turnId'=t.id::text), 0)
      > COALESCE((SELECT max(c.seq) FROM tutor_node_changes c WHERE c.session_id = ${session}), 0))`;
}

const SECTION_TURN_ORDER = `(t.status IN ('accepted', 'running')) DESC,
       (SELECT max(event.seq) FROM project_events event WHERE event.project_id=t.project_id AND event.refs->>'turnId'=t.id::text) DESC NULLS LAST,
       max(e.seq) DESC NULLS LAST, t.started_at DESC`;

// The failure a learner can retry is the one the conversation shows, never a turn from an earlier section.
const CURRENT_TURN_ID = `SELECT t.id FROM tutor_turns t LEFT JOIN tutor_entries e ON e.turn_id = t.id
     WHERE ${sectionTurn('$1')} GROUP BY t.id ORDER BY ${SECTION_TURN_ORDER} LIMIT 1`;

/**
 * The last message delivered to the turn that opened an exercise, including a failed attempt retried without another message.
 * Order by delivery, not by the announcement's position in the chat: a message typed while the Tutor was answering can precede
 * that announcement but belong to the return turn. A completed turn, an explicit stop or a section change ends the request.
 */
const REQUESTED_EXERCISES = `
  SELECT x.id, x.session_id, x.evaluation_status, request.seq
  FROM exercise_administrations x
  JOIN tutor_turns serving ON serving.id = x.tutor_turn_id
  JOIN tutor_entries announcement ON announcement.turn_id = serving.id AND announcement.action = 'exercise'
  JOIN LATERAL (
    SELECT e.seq, e.text, taking.ordinal FROM tutor_entries e JOIN tutor_turns taking ON taking.id = e.turn_id
    WHERE e.session_id = x.session_id AND e.author = 'learner' AND e.delivery_status = 'delivered'
      AND taking.ordinal <= serving.ordinal
    ORDER BY taking.ordinal DESC, e.seq DESC LIMIT 1
  ) request ON request.text = $2
  WHERE NOT EXISTS (SELECT 1 FROM tutor_turns t WHERE t.session_id = x.session_id
    AND t.ordinal >= request.ordinal AND t.ordinal < serving.ordinal AND (t.status <> 'failed' OR t.stopped_by_learner))
    AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id = x.session_id
      AND c.seq > request.seq AND c.seq < announcement.seq)`;

export async function wasExerciseRequested(client: Queryable, exerciseId: string): Promise<boolean> {
  const found = await client.query(`SELECT 1 FROM (${REQUESTED_EXERCISES}) requested WHERE requested.id = $1`, [exerciseId, EXERCISE_REQUEST_MESSAGE]);
  return found.rowCount !== 0;
}

export async function readConversation(client: Queryable, projectId: string, requestedSessionId?: string, window: ConversationWindow = {}): Promise<Record<string, unknown>> {
  const active = requestedSessionId ? null : await client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [projectId]);
  const sessionId = requestedSessionId ?? active?.rows[0]?.id ?? null;
  const pageSize = window === 'all' ? null : window.limit ?? CONVERSATION_PAGE_ENTRIES;
  const before = window === 'all' ? null : window.before ?? null;
  const page = sessionId ? await client.query<{ id: string; session_id: string; seq: number; author: string; text: string; action: string | null; question: string | null; options: string[] | null; interrupted: boolean; delivery_status: string; reply_to_entry_id: string | null; stopped_by_learner: boolean; citations: CodeCitation[]; rephrase_of: string | null; rephrase_choice: RephraseChoice | null; node_id: string | null; question_node_id: string | null; feedback_node_id: string | null; hint: boolean; web_resources: WebResource[] | null; web_search_issue: WebSearchIssue | null; plugin_calls: TutorPluginCall[] | null; activity_technique: StudyActivity['technique'] | null; teach_back: Conversation['entries'][number]['teachBack'] | null;
    rephrase_source_seq: number | null;
    rephrase_request: { seq: number; choice: RephraseChoice } | null;
    worked_example: TutorExample | null; example_phase: ExampleView['phase'] | null }>(
    `SELECT latest.*, CASE WHEN $3::int IS NOT NULL AND latest.author='tutor' AND NOT latest.interrupted THEN
       (SELECT activity_technique FROM tutor_turns WHERE id=latest.turn_id) END AS activity_technique,
     CASE WHEN $3::int IS NOT NULL AND latest.author='tutor' AND latest.rephrase_of IS NOT NULL THEN (
       SELECT original.seq FROM tutor_entries original WHERE original.id=latest.rephrase_of AND original.session_id=$1
     ) END AS rephrase_source_seq,
     CASE WHEN $3::int IS NOT NULL AND latest.author='tutor' AND latest.rephrase_of IS NOT NULL THEN (
       SELECT jsonb_build_object('seq', request.seq, 'choice', request.rephrase_choice) FROM tutor_entries request
       JOIN tutor_turns taking ON taking.id=request.turn_id JOIN tutor_turns answering ON answering.id=latest.turn_id
       WHERE request.session_id=$1 AND request.author='learner' AND request.delivery_status='delivered'
         AND request.rephrase_of=latest.rephrase_of AND request.seq < latest.seq AND taking.ordinal <= answering.ordinal
       ORDER BY request.seq DESC LIMIT 1
     ) END AS rephrase_request,
     CASE WHEN $3::int IS NOT NULL AND latest.feedback_question_id IS NOT NULL
       AND latest.seq=(SELECT max(seq) FROM tutor_study_entries WHERE session_id=$1 AND author='tutor') THEN (
       SELECT question.question_node_id FROM tutor_entries question WHERE question.id=latest.feedback_question_id
     ) END AS feedback_node_id FROM (
       SELECT id, session_id, turn_id, seq, author, text, action, CASE WHEN $3::int IS NOT NULL THEN question END AS question, options, interrupted, delivery_status, reply_to_entry_id, stopped_by_learner, citations, rephrase_of, rephrase_choice, node_id, web_resources, web_search_issue, plugin_calls,
         feedback_question_id,
         CASE WHEN $3::int IS NOT NULL THEN worked_example END AS worked_example, example_phase,
         CASE WHEN $3::int IS NOT NULL AND question_node_id <> node_id THEN question_node_id END AS question_node_id,
         ($3::int IS NOT NULL AND author='tutor' AND EXISTS (SELECT 1 FROM study_guidance g WHERE g.entry_id = e.id AND g.hint_level > 0)) AS hint,
         CASE WHEN critic_choice_id IS NOT NULL THEN teach_back || jsonb_build_object('choiceEntryId', critic_choice_id)
              WHEN author='tutor' AND critic_move IS NOT NULL THEN teach_back || jsonb_build_object('move', critic_move, 'turnId', turn_id)
              ELSE teach_back END AS teach_back
       FROM ${pageSize === null ? 'tutor_study_entries' : 'tutor_entries'} e
       WHERE session_id = $1 AND ($2::int IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3
     ) latest ORDER BY seq`, [sessionId, before, pageSize === null ? null : pageSize + 1],
  ) : { rows: [] };
  // One extra row tells whether older entries exist; it is not part of the page.
  const hasOlder = pageSize !== null && page.rows.length > pageSize;
  const entries = { rows: hasOlder ? page.rows.slice(1) : page.rows };
  const entryIds = entries.rows.map((entry) => entry.id);
  const open = sessionId ? await client.query<{ id: string; seq: number; text: string; options: string[] | null; exercise_id: string | null }>(
    `SELECT a.id, a.seq, COALESCE(a.question, a.text) AS text, a.options, paused.exercise_id
     FROM tutor_entries a JOIN learning_sessions s ON s.id = a.session_id
     LEFT JOIN LATERAL (
       SELECT request.id AS exercise_id FROM (${REQUESTED_EXERCISES}) request
       WHERE request.session_id = a.session_id AND request.seq > a.seq AND request.evaluation_status = 'evaluated'
         AND EXISTS (SELECT 1 FROM tutor_turns feedback WHERE feedback.exercise_id = request.id
           AND feedback.trigger_key LIKE 'outcome:%' AND feedback.status = 'completed')
         AND NOT EXISTS (SELECT 1 FROM tutor_study_entries t WHERE t.session_id = a.session_id AND t.author = 'tutor'
           AND NOT t.interrupted AND t.teach_back IS NULL AND t.seq > a.seq AND t.seq < request.seq)
         AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id = a.session_id AND c.seq > a.seq)
       ORDER BY request.seq DESC LIMIT 1
     ) paused ON true
     WHERE a.session_id = $1 AND ${OPEN_QUESTION} ORDER BY a.seq DESC`, [sessionId, EXERCISE_REQUEST_MESSAGE],
  ) : { rows: [] };
  const openQuestions = new Set(open.rows.map((row) => row.id));
  // The latest page also settles citations into older pages. A link from a learner message alone cannot do that.
  const earlierOpenQuestions = hasOlder && before === null
    ? open.rows.filter((row) => Number(row.seq) < Number(entries.rows[0]!.seq)).map(({ id, text }) => ({ entryId: id, text })) : [];
  const paused = before === null ? open.rows.find((row) => row.exercise_id) : undefined;
  const latest = sessionId ? await client.query<{ id: string; study_turn_id: string | null; status: string; stopped_by_learner: boolean; unavailability: string | null; retry_after_ms: number | null; completed_at: Date | null; comments_exercise: boolean }>(
    `SELECT t.id, t.status, t.stopped_by_learner, COALESCE(t.failure_unavailability, attempt.unavailability) AS unavailability, attempt.retry_after_ms, attempt.completed_at,
       t.exercise_id IS NOT NULL AS comments_exercise,
       CASE WHEN t.example_entry_id IS NOT NULL THEN (
         SELECT s.id FROM tutor_study_turns s WHERE s.session_id=t.session_id AND s.ordinal<=t.ordinal ORDER BY s.ordinal DESC LIMIT 1
       ) END AS study_turn_id
     FROM tutor_turns t
     LEFT JOIN LATERAL (SELECT unavailability, retry_after_ms, completed_at FROM provider_attempts
       WHERE tutor_turn_id=t.id ORDER BY attempt_number DESC LIMIT 1) attempt ON true
     WHERE t.id=(${CURRENT_TURN_ID})`, [sessionId],
  ) : { rows: [] };
  const reads = sessionId ? await client.query<{ id: string; read_sources: string[] }>(
    "SELECT id, read_sources FROM tutor_turns WHERE session_id=$1 AND jsonb_array_length(read_sources)>0 ORDER BY started_at, id", [sessionId],
  ) : { rows: [] };
  // Earlier versions stored a plugin attempt as a source before the interpreter even ran. Its outcome is unknown.
  const sources = reads.rows.map(({ id, read_sources }) => ({ turnId: id, sources: read_sources.filter((s) => !s.startsWith('plugin:')) }))
    .filter((read) => read.sources.length > 0);
  const reuses = sessionId ? await client.query<{ entry_id: string; static_id: string | null; block_id: string | null }>(
    'SELECT entry_id, static_id, block_id FROM tutor_artifact_reuses WHERE entry_id=ANY($1::uuid[])', [entryIds],
  ) : { rows: [] };
  const reusedByEntry = new Map(reuses.rows.map((reuse) => [reuse.entry_id, reuse]));
  const reusedStatic = reuses.rows.flatMap(({ static_id }) => static_id ? [static_id] : []);
  const reusedBlocks = reuses.rows.flatMap(({ block_id }) => block_id ? [block_id] : []);
  const artifacts = sessionId ? await client.query<{ id: string; copied: boolean; entry_id: string; type: string; status: string; retired_at: Date | null; replaces_artifact_id: string | null; reason: string | null; source: string | null; svg: string | null; semantic_summary: string | null; citations: CodeCitation[]; block_id: string | null; step_index: number | null; fixed_fallback: boolean; controls: unknown[] | null; sampled_states: number | null; value: { values: Record<string, unknown> } | null; version: number | null; outcome: string | null; opened: boolean } & ArtifactDataColumns>(
    `SELECT s.id, s.entry_id, s.type, s.status, s.retired_at, s.replaces_artifact_id, s.reason, s.copied_from_hash IS NOT NULL AS copied,
            CASE WHEN NOT $6 AND s.type IN ('interactive','animation') THEN NULL ELSE s.source END AS source,
            CASE WHEN NOT $6 AND s.type IN ('interactive','animation') THEN NULL ELSE s.svg END AS svg, s.semantic_summary, s.citations,
            s.block_id, s.step_index, s.fixed_fallback, s.controls, s.sampled_states, e.value, e.version, o.kind AS outcome,
            NOT $3 AND s.type='animation' AND EXISTS (
              SELECT 1 FROM artifact_events WHERE chart_id=s.id AND kind='displayed'
                AND presentation_session_id=$1 AND content_version=s.content_version) AS opened,
            ${ARTIFACT_DATA_COLUMNS}
     FROM static_artifacts s
     LEFT JOIN LATERAL (SELECT value, version FROM artifact_events WHERE chart_id=s.id AND kind='controls_set' AND presentation_session_id=$1 ORDER BY version DESC LIMIT 1) e ON true
     LEFT JOIN LATERAL (SELECT kind FROM artifact_events WHERE chart_id=s.id AND kind IN ('report','browser_failure') ORDER BY version DESC LIMIT 1) o ON true
     ${ARTIFACT_DATA_REFRESH_JOIN}
     WHERE ((s.session_id=$1 AND s.entry_id=ANY($2::uuid[])) OR s.id=ANY($4::uuid[]) OR s.block_id=ANY($5::uuid[]))
       AND (NOT $3::boolean OR s.retired_at IS NULL)
     ORDER BY s.reveal_index, s.retired_at NULLS LAST, s.id`, [sessionId, entryIds, window === 'all', reusedStatic, reusedBlocks, window !== 'all' && !!window.includeLabFiles],
  ) : { rows: [] };
  const view = (artifact: (typeof artifacts.rows)[number]) => {
    const ready = artifact.status === 'ready';
    const active = ready && !artifact.outcome;
    const lab = artifact.type === 'interactive' || artifact.type === 'animation';
    const interactive = artifact.type === 'interactive_chart' && active && !artifact.fixed_fallback && !artifact.retired_at;
    return {
      artifactId: artifact.id, type: ready && artifact.fixed_fallback ? 'chart' : artifact.type,
      ...(artifact.copied ? { libraryCopy: true } : {}),
      status: artifact.retired_at ? 'retired' : artifact.outcome === 'browser_failure' ? 'broken' : artifact.outcome === 'report' ? 'reported' : artifact.status,
      ...(ready ? { artifactVersion: artifact.content_version, ...artifactDataView(artifact, active && !artifact.retired_at) } : {}),
      ...(artifact.replaces_artifact_id ? { replacesArtifactId: artifact.replaces_artifact_id } : {}),
      ...(artifact.citations.length ? { citations: artifact.citations } : {}),
      ...(ready ? { semanticSummary: artifact.semantic_summary, ...(active && artifact.source !== null ? { source: artifact.source, svg: artifact.svg } : {}) } : {}),
      // Interactive charts claim only what the checks proved: the deterministic sample, never correctness.
      ...(interactive ? { controls: artifact.controls ?? [], sampledStates: artifact.sampled_states ?? 1 } : {}),
      ...((interactive || (lab && active && !artifact.retired_at)) && artifact.value ? { values: artifact.value.values, version: artifact.version } : {}),
      ...(window !== 'all' && lab && active && !artifact.retired_at ? { labSessionId: sessionId, labOpened: artifact.opened } : {}),
      note: artifact.retired_at ? ARTIFACT_NOTES.retired
        : artifact.outcome === 'browser_failure' ? (lab ? ARTIFACT_NOTES.failedLab : ARTIFACT_NOTES.browserFailure)
        : artifact.outcome === 'report' ? ARTIFACT_NOTES.reported
        : interactive ? interactiveChartNote(artifact.sampled_states ?? 1)
        : lab && ready ? ARTIFACT_NOTES.checkedLab
        : lab && artifact.status === 'pending' ? ARTIFACT_NOTES.preparingLab
        : ready ? (artifact.fixed_fallback ? ARTIFACT_NOTES.fixedFallback : ARTIFACT_NOTES.checked)
          : artifact.status === 'fallback' ? (artifact.type === 'interactive_chart' ? ARTIFACT_NOTES.chartFailed : ARTIFACT_NOTES.artifactFailed)
            : artifact.type === 'interactive_chart' ? ARTIFACT_NOTES.preparingChart : ARTIFACT_NOTES.preparingDiagram,
    };
  };
  // A block's state is its latest ArtifactEvent in this session: a block reused elsewhere starts untouched.
  const blocks = sessionId ? await client.query<{ id: string; copied: boolean; entry_id: string; type: string; content: Record<string, unknown>; semantic_summary: string; value: { step: number } | { choice: number } | null; version: number | null; reported: boolean; previously_revealed: boolean }>(
    `SELECT b.id, b.entry_id, b.type, b.copied_from_hash IS NOT NULL AS copied,
            CASE WHEN b.type='coding' THEN jsonb_build_object('objective', b.content->>'objective', 'stageCount', jsonb_array_length(b.content->'stages'))
              ELSE b.content END AS content, b.semantic_summary, e.value, e.version,
            EXISTS (SELECT 1 FROM artifact_events WHERE artifact_id=b.id AND kind='report') AS reported,
            b.type='predict' AND EXISTS (SELECT 1 FROM artifact_events prior WHERE prior.artifact_id=b.id
              AND prior.kind='prediction_chosen' AND prior.presentation_session_id<>$1
              AND (e.version IS NULL OR prior.version<e.version)) AS previously_revealed
     FROM tutor_blocks b
     LEFT JOIN LATERAL (SELECT value, version FROM artifact_events WHERE artifact_id=b.id AND kind IN ('step_reached','prediction_chosen')
       AND presentation_session_id=$1 ORDER BY version DESC LIMIT 1) e ON true
     WHERE (b.session_id=$1 AND b.entry_id = ANY($2::uuid[])) OR b.id=ANY($3::uuid[]) ORDER BY b.id`, [sessionId, entryIds, reusedBlocks],
  ) : { rows: [] };
  const blockView = (block: (typeof blocks.rows)[number]) => {
    const base = { ...(block.copied ? { libraryCopy: true } : {}), artifactId: block.id, type: block.type, status: block.reported ? 'reported' : 'ready', semanticSummary: block.semantic_summary, artifactVersion: ARTIFACT_CONTENT_VERSION };
    if (block.type === 'coding') return { ...base, ...block.content, sessionId };
    const belonging = artifacts.rows.filter((artifact) => artifact.block_id === block.id);
    if (block.type === 'steps') {
      return { ...base,
        steps: (block.content.steps as { text: string }[]).map((step, index) => {
          const own = belonging.filter((artifact) => artifact.step_index === index);
          return { ...step, ...(own.length ? { artifacts: own.map(view) } : {}) };
        }),
        ...(block.value && 'step' in block.value ? { step: block.value.step, version: block.version } : {}) };
    }
    if (block.type !== 'predict') return { ...base, ...block.content };
    const { question, options, reveal } = block.content as { question: string; options: string[]; reveal: { text: string } };
    const choice = block.value && 'choice' in block.value ? block.value.choice : undefined;
    // The result, and the visuals prepared for it, leave the server only after the first choice.
    const prediction = { ...base, question, options, ...(block.previously_revealed ? { previouslyRevealed: true as const } : {}) };
    if (choice === undefined || block.reported) return prediction;
    return { ...prediction, choice, version: block.version,
      semanticSummary: predictionSummary(block.semantic_summary, options[choice - 1], reveal.text),
      reveal: { text: reveal.text, ...(belonging.length ? { artifacts: belonging.map(view) } : {}) } };
  };
  const attachments = sessionId ? await client.query<{ message_entry_id: string; ids: string[] }>(
    `SELECT a.message_entry_id, array_agg(a.id ORDER BY a.position) AS ids FROM project_attachments a
     JOIN tutor_entries e ON e.id = a.message_entry_id WHERE e.session_id = $1 AND e.id = ANY($2::uuid[]) GROUP BY a.message_entry_id`, [sessionId, entryIds],
  ) : { rows: [] };
  const attachmentIds = new Map(attachments.rows.map((row) => [row.message_entry_id, row.ids]));
  const status = latest.rows[0]?.stopped_by_learner ? 'stopped' : latest.rows[0]?.status;
  const failure = latest.rows[0];
  const unavailable = status === 'failed' ? failure?.unavailability : undefined;
  const unavailability = unavailable === 'provider_busy' || unavailable === 'quota_exhausted' || unavailable === 'reconnect_required' ? unavailable : undefined;
  const message = failure?.unavailability === 'reconnect_required'
    ? 'Il tuo account non risponde più: ricollegalo o scegli un altro provider'
    : failure?.unavailability === 'quota_exhausted'
      ? `Quota del tuo abbonamento esaurita: si rinnova ${failure.completed_at && failure.retry_after_ms ? `alle ${new Date(failure.completed_at.getTime() + failure.retry_after_ms).toISOString()}` : 'più tardi'}`
      : failure?.unavailability === 'provider_busy'
        ? 'Il provider è ancora occupato. Riprova più tardi'
        : failure?.unavailability === 'library_changed'
          ? 'La libreria è cambiata. Ho interrotto la risposta. Riprova con i collegamenti attuali'
          : failure?.unavailability
            ? 'La configurazione del Tutor non è valida: contatta l’amministratore'
            : 'Il Tutor non è riuscito a rispondere';
  // «Verifica questo obiettivo» also holds a project with no active chat, even after the answer.
  const behindExercise = await exerciseInFlight(client, projectId, sessionId);
  const resumptions = sessionId ? await client.query<{ seq: number; suspended_at: Date }>('SELECT seq, suspended_at FROM tutor_resumptions WHERE session_id=$1 ORDER BY seq', [sessionId]) : { rows: [] };
  const changes = sessionId ? await client.query<{ seq: number; node_id: string; previous_node_id: string; changed_by: 'learner' | 'tutor' }>(
    'SELECT seq, node_id, previous_node_id, changed_by FROM tutor_node_changes WHERE session_id=$1 ORDER BY seq', [sessionId]) : { rows: [] };
  // A pending turn does not replace the last confirmed teaching step; a resumption or a change of node does.
  const nextStep = sessionId && before === null ? (await client.query<{ data: unknown }>(
    `SELECT step.data FROM project_events step
     WHERE step.project_id=$1 AND step.session_id=$2 AND step.event_type='next_step_proposed'
       AND step.seq > COALESCE((SELECT max(seq) FROM tutor_resumptions WHERE session_id=$2), 0)
       AND step.seq > COALESCE((SELECT max(seq) FROM tutor_node_changes WHERE session_id=$2), 0)
       AND NOT EXISTS (SELECT 1 FROM tutor_study_entries e WHERE e.session_id=$2 AND e.author='tutor' AND NOT e.interrupted
         AND e.teach_back IS NULL AND e.seq>step.seq)
     ORDER BY step.seq DESC LIMIT 1`, [projectId, sessionId],
  )).rows[0]?.data : undefined;
  return { sessionId, ...(latest.rows[0] ? { turnId: latest.rows[0].id } : {}),
    ...(latest.rows[0]?.study_turn_id && latest.rows[0].study_turn_id !== latest.rows[0].id ? { studyTurnId: latest.rows[0].study_turn_id } : {}),
    status: status === 'failed' ? 'failed' : status === 'accepted' || status === 'running' ? 'responding' : 'idle',
    ...(behindExercise ? { exerciseInFlight: true as const } : {}),
    // TAUGHT: the Tutor comments an exercise's outcome before the next exercise; the side panel and the composer say so meanwhile.
    ...((status === 'accepted' || status === 'running') && latest.rows[0]?.comments_exercise ? { commentingExercise: true as const } : {}),
    ...(unavailability ? { unavailability } : {}), ...(status === 'failed' ? { message } : {}),
    ...(nextStep ? { nextStep } : {}),
    ...(earlierOpenQuestions.length ? { earlierOpenQuestions } : {}),
    ...(paused ? { pausedQuestion: { entryId: paused.id, text: paused.text, exerciseId: paused.exercise_id,
      ...(paused.options ? { options: paused.options } : {}) } } : {}),
    ...(sources.length ? { reads: sources } : {}),
    ...(resumptions.rows.length ? { resumptions: resumptions.rows.map((row) => ({ seq: Number(row.seq), suspendedAt: row.suspended_at.toISOString(), label: resumptionLabel(row.suspended_at) })) } : {}),
    // ONECHAT: a chat that crossed nodes is divided in sections, the first from the start of the log; all of them, whatever page this is.
    ...(changes.rows.length ? { sections: [{ seq: 0, nodeId: changes.rows[0]!.previous_node_id },
      ...changes.rows.map((row) => ({ seq: Number(row.seq), nodeId: row.node_id, by: row.changed_by }))] } : {}),
    ...(hasOlder ? { olderCursor: Number(entries.rows[0]!.seq) } : {}),
    ...(hasOlder && before === null && open.rows[0] && Number(open.rows[0].seq) < Number(entries.rows[0]!.seq)
      ? { olderOpenQuestionSeq: Number(open.rows[0].seq) } : {}),
    entries: entries.rows.map((entry) => ({ entryId: entry.id, sessionId: entry.session_id, seq: Number(entry.seq), author: entry.author, text: entry.text,
      ...(entry.node_id ? { nodeId: entry.node_id } : {}), ...(entry.question_node_id ? { questionNodeId: entry.question_node_id } : {}),
      ...(entry.feedback_node_id ? { feedbackNodeId: entry.feedback_node_id } : {}),
      ...(entry.hint ? { hint: true } : {}),
      ...(entry.interrupted ? { interrupted: true } : {}), ...(entry.stopped_by_learner ? { interruptionReason: 'fermata da te' } : {}),
      ...(entry.author === 'learner' ? { delivery: entry.delivery_status } : {}), ...(entry.author === 'learner' && entry.delivery_status === 'queued' && behindExercise ? { deliveryNote: 'arriverà dopo l’esercizio' } : {}), ...(entry.reply_to_entry_id ? { replyToEntryId: entry.reply_to_entry_id } : {}),
      ...(entry.rephrase_of ? { rephraseOf: entry.rephrase_of } : {}), ...(entry.rephrase_choice ? { choice: entry.rephrase_choice } : {}),
      ...(entry.rephrase_source_seq !== null ? { rephraseSourceSeq: Number(entry.rephrase_source_seq) } : {}),
      ...(entry.rephrase_request && { rephraseRequestSeq: entry.rephrase_request.seq }),
      ...(entry.rephrase_request?.choice === 'simplify' ? { simplified: true as const } : {}),
      ...(entry.activity_technique ? { activityLabel: STUDY_STRATEGIES[entry.activity_technique].label } : {}),
      ...(entry.teach_back ? { teachBack: entry.teach_back } : {}),
      ...(entry.worked_example && entry.example_phase ? { example: exampleView(entry.worked_example, entry.example_phase) } : {}),
      ...(entry.question && entry.action !== 'ask' ? { hasQuestion: true } : {}),
      ...(entry.question && entry.question !== entry.text ? { questionText: entry.question } : {}),
      ...(entry.action ? { action: entry.action } : {}), ...(openQuestions.has(entry.id) ? { open: true } : {}), ...(entry.options ? { options: entry.options } : {}),
      ...(attachmentIds.has(entry.id) ? { attachmentIds: attachmentIds.get(entry.id) } : {}),
      ...(entry.citations.length ? { citations: entry.citations } : {}),
      ...(entry.web_resources ? { webResources: entry.web_resources } : {}),
      ...(entry.web_search_issue ? { webSearchIssue: entry.web_search_issue } : {}),
      ...(entry.plugin_calls ? { pluginCalls: entry.plugin_calls } : {}),
      ...(() => {
        const reuse = reusedByEntry.get(entry.id);
        const reusedVisual = reuse?.static_id ? artifacts.rows.find(({ id }) => id === reuse.static_id) : undefined;
        const reusedBlock = reuse?.block_id ? blocks.rows.find(({ id }) => id === reuse.block_id) : undefined;
        const shown = [
          ...blocks.rows.filter((block) => block.entry_id === entry.id).map(blockView),
          ...artifacts.rows.filter((artifact) => artifact.entry_id === entry.id && artifact.block_id === null).map(view),
          ...(reusedVisual ? [view(reusedVisual)] : []),
          ...(reusedBlock ? [blockView(reusedBlock)] : []),
        ];
        return shown.length ? { artifacts: shown } : {};
      })() })) };
}

/** One older page of a session's log for its owner (the cursor is the `olderCursor` of the page they hold); null when the session is not theirs or its project is archived. */
export async function readConversationPage(pool: Pool, input: { accountId: string; projectId: string; sessionId: string; before: number; limit?: number }): Promise<Record<string, unknown> | null> {
  const owner = await pool.query(
    `SELECT 1 FROM learning_sessions s JOIN projects p ON p.id = s.project_id
     WHERE s.id = $1 AND s.project_id = $2 AND p.account_id = $3
       AND COALESCE((SELECT transition FROM object_lifecycle_events WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text ORDER BY transition_order DESC LIMIT 1), 'restored') <> 'archived'`,
    [input.sessionId, input.projectId, input.accountId],
  );
  if (owner.rowCount !== 1) return null;
  return readConversation(pool, input.projectId, input.sessionId, { before: input.before, ...(input.limit === undefined ? {} : { limit: input.limit }) });
}

/**
 * An exercise started by the Tutor is open or still being prepared: no ordinary Tutor turn may start until its outcome or failure. A
 * sessionless trial (pretest, test-out) holds the Tutor only while its run runs (`concludedRunTrial`): once the run is concluded, neither
 * an unanswered question nor an answer still waiting for its difficulty or its evaluation does.
 */
export async function exerciseInFlight(client: Queryable, projectId: string, sessionId: string | null): Promise<boolean> {
  const result = await client.query<{ open: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM exercise_administrations WHERE project_id=$1 AND (session_id=$2 OR (session_id IS NULL AND NOT ${concludedRunTrial('exercise_administrations')}))
       AND evaluation_status IN ('awaiting_answer','pending') AND NOT ${exerciseLeftBehind('exercise_administrations')})
     OR EXISTS (SELECT 1 FROM exercise_preparations ep JOIN work_items w ON w.id = ep.work_id
       WHERE ep.project_id=$1 AND ep.administration_request->>'sessionId'=$2::text
         AND ep.administration_request->>'tutorTurnId' IS NOT NULL AND ${trialBookingDue('ep', 'w')}) AS open`, [projectId, sessionId]);
  return result.rows[0]!.open;
}

export async function blocksStudyHelp(client: Queryable, projectId: string, sessionId: string): Promise<boolean> {
  const assessment = await client.query(
    `SELECT 1 FROM assessment_runs WHERE project_id=$1 AND status='running'
     UNION ALL SELECT 1 FROM exercise_preparations ep JOIN work_items w ON w.id = ep.work_id
       WHERE ep.project_id=$1 AND (ep.administration_request->>'sessionId'=$2 OR ep.administration_request->>'sessionId' IS NULL)
         AND ${trialBookingDue('ep', 'w')}
     UNION ALL SELECT 1 FROM exercise_administrations WHERE project_id=$1
       AND (session_id IS NOT NULL OR NOT ${concludedRunTrial('exercise_administrations')})
       AND evaluation_status IN ('awaiting_answer','pending') AND NOT ${exerciseLeftBehind('exercise_administrations')}
     LIMIT 1`, [projectId, sessionId]);
  return assessment.rowCount !== 0;
}

export async function revealExample(pool: Pool, input: RevealExampleRequest & { accountId: string; projectId: string; now: Date }): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, sessionId, entryId, expectedActivationVersion, part, now } = input;
  const payload = { sessionId, entryId, expectedActivationVersion, part };
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'reveal_example', payload, now }, async (scope) => {
    const { client } = scope;
    const { rows } = await client.query<{ activation_version: number; example_phase: ExampleView['phase']; node_id: string }>(
      `SELECT p.activation_version, e.example_phase, s.node_id FROM tutor_entries e
       JOIN learning_sessions s ON s.id=e.session_id JOIN projects p ON p.id=s.project_id
       WHERE e.id=$1 AND e.session_id=$2 AND p.id=$3 AND s.account_id=$4 AND s.status='active' AND s.kind='study'
         AND e.example_phase IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=s.id AND c.seq>e.seq)`,
      [entryId, sessionId, projectId, accountId]);
    const entry = rows[0];
    if (!entry) return { kind: 'not_found' };
    if (entry.activation_version !== expectedActivationVersion) return { kind: 'stale', currentVersion: entry.activation_version };
    if (await blocksStudyHelp(client, projectId, sessionId)) {
      return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: sessionId, message: 'Concludi la prova prima di vedere la soluzione.' };
    }
    const next = revealPhase(entry.example_phase, part);
    if (!next || await isArchivedNode(client, projectId, entry.node_id)) {
      return { kind: 'conflict', conflictType: 'activity_changed', factId: entryId, message: 'Riapri l’esempio aggiornato nella chat.' };
    }
    await client.query('UPDATE tutor_entries SET example_phase=$2 WHERE id=$1', [entryId, next]);
    const refs = { projectId, sessionId, entryId };
    const event = await appendProjectEvent(client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId,
      refs, data: await readConversation(client, projectId, sessionId) });
    const receipt = { status: 'completed', commandId, projectId, refs, seq: event.seq, completedAt: now.toISOString() };
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

/**
 * ONECHAT: the section the chat is on was opened by a change of node and the learner has done nothing in it since (no message of theirs,
 * no outcome of an exercise of this section; the outcome of an exercise left on another node does not count): the Tutor may not move the
 * chat again from there (no chain of moves without the learner).
 */
export async function chatSectionIdle(client: Queryable, sessionId: string): Promise<boolean> {
  const result = await client.query<{ idle: boolean }>(
    `WITH change AS (SELECT max(seq) AS seq FROM tutor_node_changes WHERE session_id = $1)
     SELECT change.seq IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM tutor_entries e WHERE e.session_id = $1 AND e.author = 'learner' AND e.seq > change.seq)
       AND NOT EXISTS (SELECT 1 FROM exercise_administrations a JOIN project_events ev ON ev.project_id = a.project_id
         AND ev.event_type = 'exercise_evaluation_completed' AND ev.data->>'exerciseId' = a.id::text
         WHERE a.session_id = $1 AND ev.seq > change.seq AND NOT ${exerciseLeftBehind('a')}) AS idle
     FROM change`, [sessionId]);
  return result.rows[0]?.idle ?? false;
}

/** A visible interruption is product history, independent of expiring provider logs. */
export async function recordTutorInterruption(pool: Pool, turnId: string, attemptId: string, now: Date): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM projects WHERE id=(SELECT project_id FROM tutor_turns WHERE id=$1) FOR UPDATE', [turnId]);
    const turn = await client.query<{ project_id: string; session_id: string }>(
      `SELECT t.project_id, t.session_id FROM tutor_turns t JOIN projects p ON p.id=t.project_id
       JOIN learning_sessions s ON s.id=t.session_id
       WHERE t.id=$1 AND t.status='running' AND s.status='active' AND p.activation_version=t.activation_version`, [turnId]);
    const row = turn.rows[0];
    if (row) {
      const inserted = await client.query(
        `INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, interrupted)
         SELECT a.id, $3, $4, $1, (SELECT COALESCE(max(seq),0)+1 FROM project_events WHERE project_id=$4), 'tutor', a.partial_text, true
         FROM provider_attempts a WHERE a.id=$2 AND a.tutor_turn_id=$1 AND COALESCE(a.partial_text,'')<>''
         ON CONFLICT (id) DO NOTHING`, [turnId, attemptId, row.session_id, row.project_id]);
      if (inserted.rowCount) await appendProjectEvent(client, { projectId: row.project_id, sessionId: row.session_id,
        type: 'conversation_updated', now, refs: { projectId: row.project_id, sessionId: row.session_id, turnId, entryId: attemptId },
        data: await readConversation(client, row.project_id) });
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

/**
 * Caller holds the project lock. An exercise opened by a deferred administration wins over Tutor turns still in
 * flight: they are closed without an answer, so no explanation can be published while the trial is open
 * (the turn that wanted to publish finds itself superseded and the message can be retried after the trial).
 */
export async function supersedeActiveTutorTurns(client: PoolClient, projectId: string, now: Date): Promise<void> {
  const turns = await client.query<{ id: string; session_id: string }>(
    "UPDATE tutor_turns SET status='failed', completed_at=$2 WHERE project_id=$1 AND status IN ('accepted','running') RETURNING id, session_id", [projectId, now],
  );
  for (const turn of turns.rows) {
    await appendProjectEvent(client, { projectId, sessionId: turn.session_id, type: 'conversation_updated', now,
      refs: { projectId, sessionId: turn.session_id, turnId: turn.id }, data: await readConversation(client, projectId, turn.session_id) });
  }
}

/**
 * TUTORPREP: the project's preparation session, the one learning session without a node. The first message written while the project is
 * in preparation (ready, roadmap not approved) opens it; once closed it is never reopened, so a message after the approval is refused.
 */
async function openPreparationSession(client: PoolClient, input: { accountId: string; projectId: string; expectedActivationVersion: number; now: Date }): Promise<{ sessionId: string } | { outcome: CommandOutcome }> {
  const project = await client.query<{ status: string; activation_version: number; roadmap: string | null }>(
    'SELECT p.status, p.activation_version, r.status AS roadmap FROM projects p LEFT JOIN project_roadmaps r ON r.project_id = p.id WHERE p.id = $1', [input.projectId]);
  const row = project.rows[0];
  if (!row) return { outcome: { kind: 'not_found' } };
  if (row.activation_version !== input.expectedActivationVersion) return { outcome: { kind: 'stale', currentVersion: row.activation_version } };
  const closed: { outcome: CommandOutcome } = { outcome: { kind: 'conflict', conflictType: 'preparation_closed', factId: input.projectId, message: 'The project is not in preparation: write to the Tutor from the study conversation.' } };
  if (row.status !== 'ready' || row.roadmap === 'approved') return closed;
  const existing = await client.query<{ id: string; status: string }>("SELECT id, status FROM learning_sessions WHERE project_id = $1 AND kind = 'preparation'", [input.projectId]);
  if (existing.rows[0]) return existing.rows[0].status === 'active' ? { sessionId: existing.rows[0].id } : closed;
  // A node already opened (possible before the approval) ends the preparation conversation: it is never opened beside a study session.
  const studying = await client.query("SELECT 1 FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [input.projectId]);
  if (studying.rowCount) return closed;
  const sessionId = randomUUID();
  await client.query(
    `INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at, kind)
     VALUES ($1, $2, $3, NULL, 'active', $4, $5, $5, 'preparation')`, [sessionId, input.accountId, input.projectId, row.activation_version, input.now]);
  return { sessionId };
}

/**
 * TUTORPREP: the roadmap is approved, or a node is opened before it: the preparation conversation closes. It stays readable, suspended,
 * and takes no new message; a Tutor turn still running can no longer commit. The caller holds the project in its command.
 */
export async function closePreparationSession(client: PoolClient, projectId: string, now: Date): Promise<void> {
  const closed = await client.query<{ id: string }>(
    "UPDATE learning_sessions SET status = 'suspended', suspended_at = $2 WHERE project_id = $1 AND kind = 'preparation' AND status = 'active' RETURNING id", [projectId, now]);
  const sessionId = closed.rows[0]?.id;
  if (!sessionId) return;
  const turns = await client.query<{ id: string }>("UPDATE tutor_turns SET status = 'failed', completed_at = $2 WHERE session_id = $1 AND status IN ('accepted', 'running') RETURNING id", [sessionId, now]);
  // A study session keeps its queued messages for the turn that resumes it; this one never resumes, so they are delivered now to the
  // turn that held them (closed above, unanswered): the log shows them as written, not «in coda» forever.
  await client.query("UPDATE tutor_entries SET delivery_status = 'delivered' WHERE session_id = $1 AND delivery_status = 'queued'", [sessionId]);
  for (const turn of turns.rows) {
    await appendProjectEvent(client, { projectId, sessionId, type: 'conversation_updated', now, refs: { projectId, sessionId, turnId: turn.id }, data: await readConversation(client, projectId, sessionId) });
  }
}

function turnChanged(factId: string): CommandOutcome {
  return { kind: 'conflict', conflictType: 'tutor_turn_changed', factId, message: 'La chat è cambiata. Controlla la risposta da riprovare.' };
}

/**
 * Message and attachments are one command: they are accepted together in one transaction, also when the
 * message is queued behind a running turn, or refused together before anything is saved. `preparation`: a message written while the
 * project is in preparation (TUTORPREP), with no session in the request; the first one opens the project's preparation session.
 * `passage`: the message asks to explain that passage of the notebook, quoted in its text exactly as `notebookQuestion` writes it; the
 * passage is part of the command and, once the message is accepted, linked to it. `teachBack.reference`: the passage an explanation
 * recalls; its quote comes from the current copy of the source, never from `text`, and is linked to the explanation in the same transaction.
 */
export async function sendTutorMessage(pool: Pool, input: { accountId: string; projectId: string; commandId: string; sessionId?: string; preparation?: boolean; expectedActivationVersion: number; activity?: StudyActivity; teachBack?: TeachBackRequest; text?: string; passage?: NotebookPassage; explainAgain?: ExplainAgainIntent; rephrase?: RephraseRequest; replyToEntryId?: string; selectedOption?: true; attachments?: readonly AttachmentFile[]; attachmentLimits?: AttachmentLimits; retry?: boolean; failedTurnId?: string; now: Date }): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, preparation = false, expectedActivationVersion, activity, teachBack, explainAgain, rephrase, replyToEntryId, selectedOption, attachments = [], attachmentLimits = DEFAULT_ATTACHMENT_LIMITS, retry = false, failedTurnId, now } = input;
  const passage = input.passage ? { sourceId: input.passage.sourceId, version: input.passage.version, start: input.passage.start, end: input.passage.end } : undefined;
  const text = rephrase ? `↻ ${REPHRASE_LABELS[rephrase.choice]}${rephrase.topic ? `: ${rephrase.topic}` : ''}` : input.text;
  const standalone = rephrase?.choice === 'contrast' || rephrase?.choice === 'challenge' || rephrase?.choice === 'simplify';
  const isolated = !!rephrase?.guided || standalone;
  // The command identity covers the files through their digests, not their contents.
  const payload = { ...(preparation ? {} : { sessionId: input.sessionId }), expectedActivationVersion, ...(text === undefined ? {} : { text }), ...(passage ? { passage } : {}), ...(explainAgain ? { explainAgain } : {}), ...(rephrase ? { rephrase } : {}), ...(replyToEntryId ? { replyToEntryId } : {}), ...(selectedOption ? { selectedOption } : {}),
    ...(activity ? { activity } : {}),
    ...(teachBack ? { teachBack } : {}),
    ...(failedTurnId ? { failedTurnId } : {}),
    ...(attachments.length ? { attachments: attachments.map((file) => ({ name: file.name, byteSize: file.bytes.byteLength, sha256: createHash('sha256').update(file.bytes).digest('hex') })) } : {}) };
  const commandType = preparation ? 'send_preparation_message' : retry ? 'retry_tutor' : rephrase ? 'rephrase_tutor_entry' : text === undefined ? 'start_tutor' : 'send_tutor_message';
  return runCommand(pool, { accountId, projectId, commandId, commandType, payload, now }, async (scope) => {
    let sessionId = input.sessionId ?? '';
    if (teachBack && (text === undefined || activity || retry || preparation || explainAgain || rephrase || replyToEntryId || passage || attachments.length)) {
      return { kind: 'invalid_request', message: 'Invia la tua spiegazione senza altre azioni o allegati.' };
    }
    if (teachBack?.strategy === 'socratic' && (!isTutorTopic(text!) || (teachBack.point === 'node' && text !== SOCRATIC_NODE_MESSAGE))) {
      return { kind: 'invalid_request', message: 'Indica un solo punto su una riga di massimo 200 caratteri.' };
    }
    if (teachBack?.strategy === 'critico' && teachBack.critic === 'choice' && !isTutorTopic(text!)) {
      return { kind: 'invalid_request', message: 'Scrivi la sola scelta su una riga di massimo 200 caratteri.' };
    }
    if (activity && (text !== undefined || retry || preparation || explainAgain || replyToEntryId || passage || attachments.length)) {
      return { kind: 'invalid_request', message: 'Avvia l’attività senza messaggi, risposte o allegati.' };
    }
    if (passage && (text === undefined || explainAgain || rephrase || replyToEntryId || retry || attachments.length)) return { kind: 'invalid_request', message: 'Invia il passaggio senza altre azioni o allegati.' };
    if (preparation) {
      if (text === undefined || explainAgain || rephrase || replyToEntryId || retry || attachments.length) return { kind: 'invalid_request', message: 'A preparation message is text only.' };
      const opened = await openPreparationSession(scope.client, { accountId, projectId, expectedActivationVersion, now });
      if ('outcome' in opened) return opened.outcome;
      sessionId = opened.sessionId;
    }
    const exercise = await scope.client.query<{ id: string }>(
      `SELECT id FROM exercise_administrations WHERE project_id = $1 AND (session_id = $2 OR (session_id IS NULL AND NOT ${concludedRunTrial('exercise_administrations')}))
       AND evaluation_status IN ('awaiting_answer', 'pending') AND NOT ${exerciseLeftBehind('exercise_administrations')} ORDER BY shown_at DESC LIMIT 1`, [projectId, sessionId],
    );
    if (exercise.rows[0]) return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: exercise.rows[0].id, message: 'The tutor cannot provide help during an exercise.' };
    // T21: in a review session the learner may also ask to study; the kind of the session decides which words the code takes. A message
    // written in preparation never moves anywhere: there is no node yet.
    const kind = (await scope.client.query<{ kind: 'study' | 'review' | 'preparation' }>('SELECT kind FROM learning_sessions WHERE id = $1 AND project_id = $2', [sessionId, projectId])).rows[0]?.kind ?? 'study';
    const explicitlyMoving = !teachBack && kind !== 'preparation' && text !== undefined && !passage && !replyToEntryId && !explainAgain && isExplicitSessionChangeRequest(text, kind);
    if (!explicitlyMoving) {
      const disclosure = await getCurrentProviderDisclosure(scope.client, 'tutor', true);
      if (!disclosure) return { kind: 'invalid_request', message: 'Configure a tutor model first.' };
    }
    if (text !== undefined && new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(text)) !== text) return { kind: 'invalid_request', message: 'Text must be valid UTF-8.' };
    if (explainAgain) {
      const known = await scope.client.query("SELECT 1 FROM project_roadmaps r, jsonb_array_elements(r.proposal->'targets') target WHERE r.project_id=$1 AND r.status='approved' AND target->>'id'=$2 AND target->>'revision'=$3", [projectId, explainAgain.targetId, explainAgain.targetRevision]);
      if (!known.rowCount) return { kind: 'invalid_request', message: 'The target to explain again is not in the approved roadmap.' };
    }
    const project = await scope.client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [projectId]);
    const version = project.rows[0]?.activation_version;
    if (version === undefined) return { kind: 'not_found' };
    if (version !== expectedActivationVersion) return { kind: 'stale', currentVersion: version };
    const session = await scope.client.query<{ node_id: string | null; kind: 'study' | 'review' | 'preparation'; activation_version: number }>("SELECT node_id, kind, activation_version FROM learning_sessions WHERE id = $1 AND project_id = $2 AND account_id = $3 AND status = 'active'", [sessionId, projectId, accountId]);
    if (!session.rows[0]) return { kind: 'not_found' };
    // V05: a review session converses between its trials, never during one: until the learner closes its difficulty the trial is the plan's.
    if (session.rows[0].kind === 'review' && !explicitlyMoving && await reviewTrialOpen(scope.client, sessionId)) {
      return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: sessionId, message: 'The tutor cannot provide help during a review trial.' };
    }
    // The conversation of an archived node stays readable; it takes no new turn.
    const nodeId = session.rows[0].node_id;
    if (nodeId !== null && await isArchivedNode(scope.client, projectId, nodeId)) {
      return { kind: 'conflict', conflictType: 'node_archived', factId: nodeId, message: 'This node was archived by a roadmap patch: its conversation stays readable, new turns are not possible.' };
    }
    if (selectedOption && (!replyToEntryId || attachments.length)) return { kind: 'invalid_request', message: 'A choice requires its question and no attachments.' };
    if (replyToEntryId) {
      // Only a validated choice can confirm an answer before the Tutor has judged it.
      if (rephrase || explainAgain || text === EXERCISE_REQUEST_MESSAGE || text === HINT_REQUEST_MESSAGE || text === undefined || retry) return { kind: 'invalid_request', message: 'Only a message can answer a question.' };
      const question = await scope.client.query(
        `SELECT 1 FROM tutor_entries a JOIN learning_sessions s ON s.id = a.session_id
         WHERE a.id=$1 AND a.session_id=$2
           AND (NOT $4::boolean OR (a.action='ask' AND a.options ? $3))
           AND ((${OPEN_QUESTION}) OR
             ($4 AND a.author='tutor' AND NOT a.interrupted
               AND NOT EXISTS (SELECT 1 FROM tutor_study_entries e WHERE e.session_id=a.session_id AND e.seq>a.seq AND NOT e.interrupted)))`,
        [replyToEntryId, sessionId, text, selectedOption ?? false],
      );
      if (!question.rowCount) return { kind: 'conflict', conflictType: 'question_not_open', factId: replyToEntryId, message: 'The question is no longer open.' };
    }
    if (rephrase) {
      if (rephrase.guided && rephrase.choice !== 'example') return { kind: 'invalid_request', message: 'La guida richiede un esempio.' };
      if (isolated && kind !== 'study') return { kind: 'invalid_request', message: 'Apri una chat di studio per chiedere questo aiuto.' };
      const target = await scope.client.query(`SELECT 1 FROM tutor_study_entries e WHERE id=$1 AND session_id=$2 AND author='tutor' AND NOT interrupted
        AND ($4::text IS NULL OR COALESCE(e.question_node_id, e.node_id, $4) = $4)
        AND (NOT $3::boolean OR NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=$2 AND c.seq>e.seq))`,
      [rephrase.entryId, sessionId, isolated, standalone ? nodeId : null]);
      if (!target.rowCount) return { kind: 'not_found' };
      // ↻ is no path of help during a trial, nor while the Tutor prepares one: it is refused, never held like a message.
      if (await exerciseInFlight(scope.client, projectId, sessionId)) return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: sessionId, message: 'The tutor cannot provide help during an exercise.' };
      if (rephrase.choice === 'code' && !await createRepositoryReader(scope.client, accountId, projectId).available()) {
        return { kind: 'conflict', conflictType: 'repository_unavailable', factId: projectId, message: 'Importa un repository per vedere il codice.' };
      }
    }
    if (!teachBack && text === HINT_REQUEST_MESSAGE && (kind !== 'study' || await exerciseInFlight(scope.client, projectId, sessionId))) {
      return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: sessionId, message: 'I suggerimenti sono disponibili soltanto sulle domande della chat.' };
    }
    if (!teachBack && text === EXERCISE_REQUEST_MESSAGE && kind === 'study') {
      const booked = await chatTrialBooked(scope.client, projectId, sessionId);
      if (booked) return { kind: 'conflict', conflictType: 'exercise_preparation_in_progress', factId: booked, message: 'Sto già preparando una prova per questa chat.' };
      const practice = await practiceConflict(scope.client, sessionId, true);
      if (practice) return practice;
    }
    const reference = teachBack && 'reference' in teachBack ? teachBack.reference : undefined;
    const chosen = passage ?? reference;
    let selected: (NotebookPassage & { quote: string }) | undefined;
    if (chosen) {
      const quote = await notebookQuote(scope.client, projectId, chosen);
      if (quote === null || (reference && !/[^\s\uFFFC]/u.test(quote))) {
        return { kind: 'conflict', conflictType: 'notebook_passage_unavailable', factId: chosen.sourceId, message: 'Il passaggio non è più disponibile.' };
      }
      if (passage && text !== notebookQuestion(quote)) return { kind: 'invalid_request', message: 'Il testo deve corrispondere al passaggio selezionato.' };
      selected = { ...chosen, quote };
    }
    let accepted: readonly AcceptedAttachment[] = [];
    if (attachments.length) {
      const decision = await decideProjectAttachments(scope.client, projectId, attachments, attachmentLimits);
      if (decision.kind === 'refused') return { kind: 'attachment_refused', file: decision.refusal.name, reason: decision.refusal.reason, message: decision.refusal.message };
      accepted = decision.attachments;
    }
    const active = await scope.client.query<{ id: string }>("SELECT id FROM tutor_turns WHERE session_id = $1 AND status IN ('accepted', 'running')", [sessionId]);
    // A direct request to change node must win over an unfinished Tutor action, before it can open another exercise.
    if (active.rows[0] && explicitlyMoving) await supersedeActiveTutorTurns(scope.client, projectId, now);
    // An exercise the Tutor chose is still being prepared: no ordinary turn may start before its outcome, so the message waits.
    const holdingTurn = (explicitlyMoving ? undefined : active.rows[0]) ?? (text !== undefined && !teachBack && !retry && await exerciseInFlight(scope.client, projectId, sessionId)
      ? (await scope.client.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id=$1 ORDER BY ordinal DESC LIMIT 1', [sessionId])).rows[0] : undefined);
    if (holdingTurn) {
      if (teachBack || isolated || (!retry && text === undefined)) return { kind: 'conflict', conflictType: 'tutor_turn_active', factId: holdingTurn.id, message: 'The tutor is responding.' };
      if (text !== undefined) {
        const entryId = await insertLearnerMessage(scope.client, { projectId, sessionId, turnId: holdingTurn.id, text, delivery: 'queued', now, explicitlyMoving, passage: selected, ...(explainAgain ? { explainAgain } : {}), ...(rephrase ? { rephrase } : {}), ...(replyToEntryId ? { replyToEntryId } : {}), ...(selectedOption ? { selectedOption } : {}) });
        await storeMessageAttachments(scope.client, { accountId, projectId, commandId, messageEntryId: entryId, now, attachments: accepted });
        const refs = { projectId, sessionId, turnId: holdingTurn.id, entryId };
        const event = await appendProjectEvent(scope.client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId, refs, data: await readConversation(scope.client, projectId) });
        // I23: the study activity is the learner's (pause, return, adherence): the account's time; the turn's instants stay the instance's.
        // A conversation in preparation is no study: there is nothing to study yet.
        if (kind !== 'preparation') await recordStudyActivity(scope.client, { projectId, sessionId, commandId, kind: 'tutor_interaction', targetIds: await sessionTargetIds(scope.client, projectId, sessionId), refs: { entryId }, now: await accountNow(scope.client, accountId, now) });
        const receipt = { status: 'completed', commandId, projectId, refs, seq: event.seq, completedAt: now.toISOString() };
        await storeCommand(scope, receipt, event.seq, null);
        return { kind: 'completed', receipt, queueWorkId: null };
      }
      const latest = await scope.client.query<{ seq: number }>('SELECT max(seq)::int AS seq FROM project_events WHERE project_id=$1', [projectId]);
      const existing = await scope.client.query<{ receipt: Record<string, unknown>; failed_turn_id: string | null }>(
        `SELECT receipt, payload->>'failedTurnId' AS failed_turn_id FROM commands
         WHERE project_id=$1 AND receipt->>'workId'=$2 AND command_id::text=receipt->>'commandId'`, [projectId, holdingTurn.id]);
      if (failedTurnId && existing.rows[0]?.failed_turn_id !== failedTurnId) return turnChanged(failedTurnId);
      const receipt = existing.rows[0]?.receipt ?? { status: 'accepted', commandId, projectId, refs: { projectId, sessionId, turnId: holdingTurn.id }, workId: holdingTurn.id, seq: latest.rows[0]!.seq, acceptedAt: now.toISOString() };
      await storeCommand(scope, receipt, latest.rows[0]!.seq, null);
      return { kind: 'accepted', receipt, queueWorkId: null };
    }
    let confirmedReads: unknown[] = [];
    // A retried return turn keeps the fact it had to comment on, under a key of its own (the original key deduplicates the original delivery).
    let retriedReturn: { exerciseId: string; kind: ExerciseReturnKind } | null = null;
    let technique = activity?.technique;
    const target = activity ?? teachBack;
    let teachBackEntryId: string | null = teachBack ? randomUUID() : null;
    let exampleEntryId: string | null = isolated ? randomUUID() : null;
    let defense: { focus: CriticFocus; choiceId: string } | undefined;
    if (retry) {
      const latest = await scope.client.query<{ id: string; status: string; confirmed_reads: unknown[]; exercise_id: string | null; trigger_key: string | null;
        activity_technique: StudyActivity['technique'] | null; teach_back_entry_id: string | null; example_entry_id: string | null; stopped_by_learner: boolean; activation_version: number; node_id: string | null }>(
        `SELECT id, status, stopped_by_learner, confirmed_reads, exercise_id, trigger_key, activity_technique, teach_back_entry_id, example_entry_id, activation_version, node_id
         FROM tutor_turns WHERE id=(${CURRENT_TURN_ID})`, [sessionId]);
      const failed = latest.rows[0];
      if (!failed || failed.status !== 'failed' || failed.stopped_by_learner || (failedTurnId && failedTurnId !== failed.id)) {
        if (failedTurnId) return turnChanged(failedTurnId);
        return { kind: 'invalid_request', message: 'No failed tutor turn to retry.' };
      }
      if (failed.activity_technique || failed.teach_back_entry_id || failed.example_entry_id) {
        if (!failedTurnId || failed.activation_version < session.rows[0].activation_version || failed.node_id !== nodeId) {
          return { kind: 'conflict', conflictType: 'activity_closed', factId: sessionId, message: 'Questa attività è terminata.' };
        }
        technique = failed.activity_technique ?? undefined;
        teachBackEntryId = failed.teach_back_entry_id;
        exampleEntryId = failed.example_entry_id;
      }
      confirmedReads = failed.confirmed_reads;
      if (failed.exercise_id) retriedReturn = { exerciseId: failed.exercise_id, kind: exerciseReturnKind(failed.trigger_key) };
    } else if (target) {
      const previous = await scope.client.query<{ id: string; status: string; stopped_by_learner: boolean; node_id: string | null }>(
        `SELECT t.id, t.status, t.stopped_by_learner, t.node_id FROM tutor_turns t
         WHERE t.session_id=$1 AND t.id=$2
           AND NOT EXISTS (SELECT 1 FROM tutor_turns later WHERE later.session_id=$1 AND later.ordinal > t.ordinal)
           AND EXISTS (SELECT 1 FROM project_events e WHERE e.project_id=t.project_id AND e.refs->>'turnId'=t.id::text
             AND e.seq > COALESCE((SELECT max(seq) FROM tutor_node_changes WHERE session_id=$1),0))`, [sessionId, target.afterTurnId]);
      const last = previous.rows[0];
      if (kind !== 'study' || target.conceptId !== nodeId || last?.node_id !== nodeId
          || (last.status !== 'completed' && !last.stopped_by_learner)) {
        return { kind: 'conflict', conflictType: 'activity_changed', factId: sessionId, message: 'La chat è cambiata. Riapri l’attività.' };
      }
      if (teachBack?.strategy === 'socratic' && typeof teachBack.point === 'object') {
        const source = await scope.client.query(
          `SELECT 1 FROM tutor_entries a WHERE a.session_id=$1 AND a.id=$2 AND a.author='tutor' AND NOT a.interrupted
           AND (a.action='ask' OR a.question IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM tutor_entries r WHERE r.reply_to_entry_id=a.id AND r.reply_confirmed)
           AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=$1 AND c.seq>a.seq)`,
          [sessionId, teachBack.point.questionEntryId]);
        if (!source.rowCount) return { kind: 'conflict', conflictType: 'activity_changed', factId: sessionId, message: 'La domanda non è più aperta in questa sezione.' };
      }
      if (teachBack?.strategy === 'critico' && teachBack.critic === 'answer') {
        const { rows } = await scope.client.query<{ focus: string; choice_id: string }>(
          `SELECT question.critic_move AS focus, COALESCE(reply.critic_choice_id, reply.id) AS choice_id
           FROM tutor_entries question
           JOIN tutor_study_turns t ON t.id=question.turn_id
           JOIN tutor_entries reply ON reply.session_id=question.session_id AND reply.id=(question.teach_back->>'entryId')::uuid
           WHERE question.session_id=$1 AND question.author='tutor' AND NOT question.interrupted
             AND t.status='completed' AND NOT t.stopped_by_learner
             AND NOT EXISTS (SELECT 1 FROM tutor_study_turns later WHERE later.session_id=$1 AND later.ordinal>t.ordinal)
             AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=$1 AND c.seq>question.seq)
             AND question.critic_move IS NOT NULL AND reply.author='learner' AND reply.critic_move IS NOT NULL`,
          [sessionId]);
        const source = rows[0];
        if (last.stopped_by_learner || !source || !isCriticFocus(source.focus)) {
          return { kind: 'conflict', conflictType: 'activity_changed', factId: sessionId, message: 'Non c’è una domanda del Critico a cui rispondere.' };
        }
        defense = { focus: source.focus, choiceId: source.choice_id };
      }
    } else if (text === undefined) {
      // A chat is opened once per section (ONECHAT): no turn of it was published since its latest change of node, the Tutor's turn that
      // moved it aside (its completion is published after the move).
      const existing = await scope.client.query<{ id: string }>(
        `SELECT t.id FROM tutor_turns t WHERE t.session_id = $1 AND (NOT EXISTS (SELECT 1 FROM tutor_node_changes WHERE session_id = $1) OR EXISTS (
           SELECT 1 FROM project_events e WHERE e.project_id = t.project_id AND e.refs->>'turnId' = t.id::text
             AND e.seq > (SELECT max(seq) FROM tutor_node_changes WHERE session_id = $1))
           AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id = $1 AND c.turn_id = t.id)) LIMIT 1`, [sessionId]);
      if (existing.rows[0]) return { kind: 'conflict', conflictType: 'tutor_already_started', factId: existing.rows[0].id, message: 'The conversation has already started.' };
    }
    if ((teachBackEntryId || exampleEntryId) && await blocksStudyHelp(scope.client, projectId, sessionId)) {
      return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: sessionId, message: 'Concludi la prova prima di chiedere la spiegazione.' };
    }
    if (technique && await exerciseInFlight(scope.client, projectId, sessionId)) {
      return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: sessionId, message: 'Concludi la prova prima di avviare un’attività.' };
    }
    const turnId = randomUUID();
    let entryId: string | undefined;
    await scope.client.query(`INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, confirmed_reads, exercise_id, trigger_key, activity_technique, teach_back_entry_id, example_entry_id)
      VALUES ($1,$2,$3,$4,$5,'accepted',$6,$7::jsonb,$8,$9,$10,$11,$12)`, [turnId, sessionId, projectId, accountId, version, now, JSON.stringify(confirmedReads),
      retriedReturn?.exerciseId ?? null, retriedReturn ? `${retriedReturn.kind}:retry:${turnId}` : null, technique ?? null, teachBackEntryId, exampleEntryId]);
    // An activity has its own message: what waits in the queue stays there.
    const ownActivity = technique !== undefined || teachBackEntryId !== null || exampleEntryId !== null;
    if (text !== undefined) {
      entryId = await insertLearnerMessage(scope.client, { projectId, sessionId, turnId, text, delivery: ownActivity ? 'delivered' : 'queued', now, explicitlyMoving, passage: passage && selected,
        exampleEntryId,
        ...(teachBack ? { teachBack: { entryId: teachBackEntryId!, defense,
          choice: teachBack.strategy === 'socratic' ? { strategy: 'socratic', point: teachBack.point }
            : teachBack.strategy === 'critico' ? { strategy: teachBack.strategy } : { strategy: teachBack.strategy, topic: teachBack.topic } } } : {}),
        ...(explainAgain ? { explainAgain } : {}), ...(rephrase ? { rephrase } : {}), ...(replyToEntryId ? { replyToEntryId } : {}), ...(selectedOption ? { selectedOption } : {}) });
      if (reference && selected) await linkNotebookPassage(scope.client, entryId, selected, selected.quote);
      await storeMessageAttachments(scope.client, { accountId, projectId, commandId, messageEntryId: entryId, now, attachments: accepted });
    }
    // Retrying a failed variant must not take its successor in hand, even if the successor is ordinary text.
    if (!ownActivity && (!retry || !await readRephraseIntent(scope.client, sessionId, null))) {
      await takeQueuedMessages(scope.client, sessionId, turnId, !retry ? 'next' : retriedReturn ? 'exercise' : 'own');
    }
    const refs = { projectId, sessionId, turnId, ...(entryId ? { entryId } : {}) };
    const event = await appendProjectEvent(scope.client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId, refs, data: await readConversation(scope.client, projectId) });
    // A message to the Tutor is a didactic interaction; opening the conversation, retrying a failed turn or asking during the preparation is not.
    if (entryId && !retry && kind !== 'preparation') await recordStudyActivity(scope.client, { projectId, sessionId, commandId, kind: 'tutor_interaction', targetIds: await sessionTargetIds(scope.client, projectId, sessionId), refs: { entryId }, now: await accountNow(scope.client, accountId, now) });
    const receipt = text === undefined
      ? { status: 'accepted', commandId, projectId, refs, workId: turnId, seq: event.seq, acceptedAt: now.toISOString() }
      : { status: 'completed', commandId, projectId, refs, seq: event.seq, completedAt: now.toISOString() };
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: text === undefined ? 'accepted' : 'completed', receipt, queueWorkId: null };
  });
}

const IMPLICIT_REPLY_TARGET = `SELECT a.id FROM (
    SELECT q.id, q.seq FROM tutor_entries q WHERE q.session_id=$2 AND q.author='tutor' AND NOT q.interrupted
      AND (q.action='ask' OR q.question IS NOT NULL) ORDER BY q.seq DESC LIMIT 1
  ) a WHERE NOT EXISTS (SELECT 1 FROM tutor_entries r WHERE r.reply_to_entry_id=a.id AND r.reply_confirmed)
    AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=$2 AND c.seq>a.seq)
    AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.project_id=$3 AND e.session_id=$2
      AND e.event_type IN ('next_node_requested', 'next_step_proposed') AND e.seq>a.seq)`;

type ExerciseCommentState = 'contested' | 'pending_question' | 'open';

export async function exerciseCommentState(client: PoolClient, exerciseId: string, sessionId: string, projectId: string): Promise<ExerciseCommentState> {
  const evidence = await client.query<{ state: ExerciseCommentState }>(`SELECT CASE
    WHEN EXISTS (SELECT 1 FROM evidence_contestations c WHERE c.evidence_id=e.id) THEN 'contested'
    WHEN EXISTS (${IMPLICIT_REPLY_TARGET}) THEN 'pending_question'
    ELSE 'open' END AS state FROM exercise_evidences e WHERE e.exercise_id=$1`, [exerciseId, sessionId, projectId]);
  return evidence.rows[0]!.state;
}
/**
 * A learner message with no «Rispondi» replies to the latest question the Tutor asked in its chat (an `ask`, or a message that left one in
 * `question`, TUTOR12), while no confirmed answer, change of node or end of the activity followed it. A command replies to nothing and
 * leaves the question to the reply that follows it: a request to change session, a «Riformula» choice, «Spiegami di nuovo questo», the
 * composer's exercise request. A validated choice is confirmed at once. Free text, even with «Rispondi», is only a
 * candidate until the Tutor's turn that takes it gives a verdict on the question.
 */
async function insertLearnerMessage(client: PoolClient, input: { projectId: string; sessionId: string; turnId: string; text: string; delivery: 'queued' | 'delivered'; explicitlyMoving: boolean; passage: (NotebookPassage & { quote: string }) | undefined; explainAgain?: ExplainAgainIntent; rephrase?: RephraseRequest; exampleEntryId?: string | null; teachBack?: { entryId: string; choice: IsolatedTutorChoice; defense?: { focus: CriticFocus; choiceId: string } }; replyToEntryId?: string; selectedOption?: true; now: Date }): Promise<string> {
  const entryId = input.teachBack?.entryId ?? input.exampleEntryId ?? randomUUID();
  const command = input.explicitlyMoving || input.teachBack !== undefined || input.rephrase !== undefined || input.explainAgain !== undefined || input.text === EXERCISE_REQUEST_MESSAGE || input.text === HINT_REQUEST_MESSAGE || input.passage !== undefined;
  await client.query(
    `INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, delivery_status, reply_to_entry_id, explain_again, rephrase_of, rephrase_choice, rephrase_at, reply_confirmed, from_notebook, teach_back, critic_move, critic_choice_id)
     VALUES ($1,$2,$3,$4,(SELECT COALESCE(max(seq),0)+1 FROM project_events WHERE project_id=$3),'learner',$5,$6,
       COALESCE($11::uuid, CASE WHEN NOT $12::boolean THEN (${IMPLICIT_REPLY_TARGET}) END),$7::jsonb,$8,$9,$10,$17,$13,$14::jsonb,$15,$16)`,
    [entryId, input.sessionId, input.projectId, input.turnId, input.text, input.delivery, input.explainAgain ? JSON.stringify(input.explainAgain) : null,
      input.rephrase?.entryId ?? null, input.rephrase?.choice ?? null, input.rephrase ? input.now : null, input.replyToEntryId ?? null, command, !!input.passage,
      input.teachBack ? JSON.stringify(input.teachBack.choice) : null,
      input.teachBack?.choice.strategy === 'critico' ? input.teachBack.defense?.focus ?? 'choice' : null,
      input.teachBack?.defense?.choiceId ?? null, input.selectedOption ?? false]);
  if (input.passage) await linkNotebookPassage(client, entryId, input.passage, input.passage.quote);
  return entryId;
}

/**
 * Take the leading run of ordinary messages or one choice, never both. `own`: a retry already has its own intent and takes no choice.
 * `exercise`: the return of an exercise comments it, so a «Spiegami di nuovo questo» waits for the next turn too.
 */
async function takeQueuedMessages(client: PoolClient, sessionId: string, turnId: string, turn: 'next' | 'own' | 'exercise'): Promise<void> {
  await client.query(
    `WITH queue AS (
       SELECT id, seq, rephrase_of, explain_again FROM tutor_entries WHERE session_id=$1 AND delivery_status='queued'
     ), boundary AS (
       SELECT min(seq) AS first_seq, min(seq) FILTER (WHERE rephrase_of IS NOT NULL OR ($3='exercise' AND explain_again IS NOT NULL)) AS choice_seq FROM queue
     )
     UPDATE tutor_entries e SET turn_id=$2, delivery_status='delivered'
     FROM queue q, boundary b WHERE e.id=q.id
       AND (b.choice_seq IS NULL OR q.seq < b.choice_seq OR ($3='next' AND q.seq=b.first_seq))`, [sessionId, turnId, turn]);
}

/** Caller holds the project lock; delivery and the following turn are one durable transition. */
export async function deliverQueuedTutorMessages(client: PoolClient, sessionId: string, now: Date): Promise<string | null> {
  const session = await client.query<{ project_id: string; account_id: string; activation_version: number }>(
    `SELECT s.project_id,s.account_id,p.activation_version FROM learning_sessions s JOIN projects p ON p.id=s.project_id
     WHERE s.id=$1 AND s.status='active'
       AND NOT EXISTS (SELECT 1 FROM tutor_turns WHERE session_id=$1 AND status IN ('accepted','running'))
       AND NOT EXISTS (SELECT 1 FROM exercise_administrations WHERE project_id=s.project_id
         AND (session_id=$1 OR (session_id IS NULL AND NOT ${concludedRunTrial('exercise_administrations')})) AND evaluation_status IN ('awaiting_answer','pending')
         AND NOT ${exerciseLeftBehind('exercise_administrations')})
       AND NOT EXISTS (SELECT 1 FROM exercise_preparations WHERE project_id=s.project_id AND status='pending'
         AND administration_request->>'sessionId'=$1::text AND administration_request->>'tutorTurnId' IS NOT NULL)
       AND EXISTS (SELECT 1 FROM tutor_entries WHERE session_id=$1 AND delivery_status='queued')`, [sessionId]);
  const row = session.rows[0];
  if (!row) return null;
  const turnId = randomUUID();
  await client.query("INSERT INTO tutor_turns (id,session_id,project_id,account_id,activation_version,status,started_at) VALUES ($1,$2,$3,$4,$5,'accepted',$6)", [turnId, sessionId, row.project_id, row.account_id, row.activation_version, now]);
  await takeQueuedMessages(client, sessionId, turnId, 'next');
  return turnId;
}

/** What a return turn comments on: the outcome of an exercise or the technical failure of one evaluation run. */
export type ExerciseReturnKind = 'outcome' | 'failure';

/** The kind is the prefix of the trigger key (`outcome:…`, `failure:…`; a retried return turn adds `:retry:<turnId>`). */
export function exerciseReturnKind(triggerKey: string | null): ExerciseReturnKind {
  return triggerKey?.startsWith('failure:') ? 'failure' : 'outcome';
}

interface ReturnTarget { project_id: string; account_id: string; session_id: string; activation_version: number }

/**
 * ONECHAT (decision of the orchestrator, option b): an exercise keeps the node it was given on. The first change of node of its chat after
 * it was given (`tutor_node_changes`, by seq) says which node that was (`previous_node_id`); while the chat is on another node the exercise
 * is left behind, and its outcome is treated like one of a suspended session: «esito da vedere» on that node, no return turn in the current
 * section, the comment when the chat comes back there. `a` is the alias of `exercise_administrations`.
 */
export function exerciseLeftBehind(a: string): string {
  return `EXISTS (SELECT 1 FROM learning_sessions ls, LATERAL (SELECT c.previous_node_id FROM tutor_node_changes c WHERE c.session_id = ls.id
      AND c.seq > (SELECT min(e.seq) FROM project_events e WHERE e.project_id = ${a}.project_id AND e.event_type = 'exercise_administered' AND e.refs->>'exerciseId' = ${a}.id::text)
      ORDER BY c.seq LIMIT 1) first_change
    WHERE ls.id = ${a}.session_id AND ls.node_id <> first_change.previous_node_id)`;
}

/**
 * ONECHAT: whether the study chat `session` moved to another node than the target's after the request accepted at `acceptedSeq`: an item
 * prepared for the node left is not administered in the chat any more. Only a change of node after the request counts: an item asked for
 * on a node (even for a target of another one) is shown there. Arguments are SQL expressions.
 */
export function chatLeftTarget(project: string, session: string, target: string, acceptedSeq: string): string {
  return `EXISTS (SELECT 1 FROM learning_sessions left_chat, project_roadmaps left_roadmap, jsonb_array_elements(left_roadmap.proposal->'targets') left_target
    WHERE left_chat.id = ${session} AND left_chat.kind = 'study' AND left_roadmap.project_id = ${project} AND left_roadmap.status = 'approved'
      AND left_target->>'id' = ${target} AND left_target->>'conceptId' IS DISTINCT FROM left_chat.node_id
      AND EXISTS (SELECT 1 FROM tutor_node_changes left_change WHERE left_change.session_id = left_chat.id AND left_change.seq > ${acceptedSeq}))`;
}

/**
 * The pending preparation `ep` (its work `w`) will still open a trial when ready: one asked for a study chat that has not left the node of
 * its goal, or a test-out of no run, both under the approved roadmap they were asked for. Arguments are SQL aliases.
 */
export function trialBookingDue(ep: string, w: string): string {
  return `(${ep}.status = 'pending'
    AND ${ep}.roadmap_version = (SELECT due_roadmap.version FROM project_roadmaps due_roadmap WHERE due_roadmap.project_id = ${ep}.project_id AND due_roadmap.status = 'approved')
    AND CASE WHEN ${ep}.administration_request->>'sessionId' IS NULL THEN ${ep}.administration_request->>'testOut' = 'true' AND ${ep}.administration_request->>'assessmentRunId' IS NULL
      ELSE NOT ${chatLeftTarget(`${ep}.project_id`, `(${ep}.administration_request->>'sessionId')::uuid`, `${ep}.target_id`, `${w}.accepted_seq`)} END)`;
}

/** The trials due beside this study chat (`trialBookingDue`): those booked for it and a test-out of no run, first booked first. */
export async function chatTrialsBooked(client: Queryable, projectId: string, sessionId: string | null): Promise<{ workId: string; targetId: string }[]> {
  const booked = await client.query<{ work_id: string; target_id: string }>(
    `SELECT ep.work_id, ep.target_id FROM exercise_preparations ep JOIN work_items w ON w.id = ep.work_id
     WHERE ep.project_id = $1 AND (ep.administration_request->>'sessionId' = $2::text OR ep.administration_request->>'sessionId' IS NULL)
       AND ${trialBookingDue('ep', 'w')} ORDER BY w.accepted_seq, ep.work_id`, [projectId, sessionId]);
  return booked.rows.map((row) => ({ workId: row.work_id, targetId: row.target_id }));
}

/** The first trial due beside this study chat, if any: no other trial or practice starts there meanwhile. */
export async function chatTrialBooked(client: Queryable, projectId: string, sessionId: string | null): Promise<string | null> {
  return (await chatTrialsBooked(client, projectId, sessionId))[0]?.workId ?? null;
}

/** The physical turn the chat shows as its latest in the current section (`Conversation.turnId`), if any. */
export async function latestSectionTurn(client: Queryable, sessionId: string) {
  const found = await client.query<{ id: string; status: 'accepted' | 'running' | 'completed' | 'stopped' | 'failed' }>(
    `SELECT t.id, CASE WHEN t.stopped_by_learner THEN 'stopped' ELSE t.status END AS status FROM tutor_turns t
     WHERE t.id=(${CURRENT_TURN_ID})`, [sessionId]);
  return found.rows[0] ?? null;
}

/** TAUGHT: every exercise of the active study session has a return, whatever started it (side panel, the Tutor's action). */
async function findReturnTarget(client: PoolClient, exerciseId: string): Promise<ReturnTarget | null> {
  const found = await client.query<ReturnTarget>(
    `SELECT a.project_id, a.account_id, a.session_id, p.activation_version FROM exercise_administrations a
     JOIN learning_sessions s ON s.id=a.session_id AND s.status='active' AND s.kind='study' JOIN projects p ON p.id=a.project_id
     WHERE a.id=$1 AND NOT ${exerciseLeftBehind('a')}`, [exerciseId]);
  return found.rows[0] ?? null;
}

async function insertReturnTurn(client: PoolClient, row: ReturnTarget, exerciseId: string | null, key: string, now: Date): Promise<string | null> {
  const turnId = randomUUID();
  const inserted = await client.query(
    `INSERT INTO tutor_turns (id,session_id,project_id,account_id,activation_version,status,started_at,exercise_id,trigger_key)
     VALUES ($1,$2,$3,$4,$5,'accepted',$6,$7,$8) ON CONFLICT (trigger_key) WHERE trigger_key IS NOT NULL DO NOTHING`,
    [turnId, row.session_id, row.project_id, row.account_id, row.activation_version, now, exerciseId, key]);
  if (!inserted.rowCount) return null;
  // A choice that waited is the intent of a plain resumption, unless an earlier one is still to be answered.
  await takeQueuedMessages(client, row.session_id, turnId, exerciseId ? 'exercise' : await readRephraseIntent(client, row.session_id, null) ? 'own' : 'next');
  await publishStartedTurn(client, row.project_id, row.session_id, turnId, now);
  return turnId;
}

/**
 * The outcome (or the technical failure of one evaluation run) of an exercise of the active study session starts exactly one
 * Tutor turn, which also takes the queued messages. Caller holds the project lock; `trigger_key` makes a redelivery a no-op.
 * A session has one active turn: if one is still running, the return is stored and starts when that turn ends
 * (`startDeferredExerciseReturn`), so the commit of the outcome never depends on the free place.
 * The outcome of an exercise of a suspended study session is stored the same way (TAUGHT): it is commented when that node is resumed
 * (`resumeTutorSession`); so is the outcome of an exercise its chat left behind on another node (ONECHAT): it is commented when the chat
 * comes back to that node (`moveChatToNode`). Without a configured Tutor model no turn starts.
 */
export async function startExerciseReturnTurn(client: PoolClient, input: { exerciseId: string; trigger: { kind: 'outcome' } | { kind: 'failure'; evaluationRunId: string }; now: Date }): Promise<string | null> {
  if (!await getCurrentProviderDisclosure(client, 'tutor', true)) return null;
  const key = input.trigger.kind === 'outcome' ? `outcome:${input.exerciseId}` : `failure:${input.trigger.evaluationRunId}`;
  const row = await findReturnTarget(client, input.exerciseId);
  if (!row) {
    if (input.trigger.kind === 'outcome') {
      await client.query(
        `INSERT INTO tutor_deferred_returns (trigger_key, session_id, exercise_id, created_at)
         SELECT $1, a.session_id, a.id, $3 FROM exercise_administrations a JOIN learning_sessions s ON s.id=a.session_id AND s.kind='study'
           AND (s.status='suspended' OR ${exerciseLeftBehind('a')})
         WHERE a.id=$2 AND NOT EXISTS (SELECT 1 FROM tutor_turns WHERE trigger_key=$1) ON CONFLICT (trigger_key) DO NOTHING`,
        [key, input.exerciseId, input.now]);
    }
    return null;
  }
  const active = await client.query("SELECT 1 FROM tutor_turns WHERE session_id=$1 AND status IN ('accepted','running')", [row.session_id]);
  if (active.rowCount) {
    await client.query(
      `INSERT INTO tutor_deferred_returns (trigger_key, session_id, exercise_id, created_at)
       SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM tutor_turns WHERE trigger_key=$1) ON CONFLICT (trigger_key) DO NOTHING`,
      [key, row.session_id, input.exerciseId, input.now]);
    return null;
  }
  return insertReturnTurn(client, row, input.exerciseId, key, input.now);
}

/**
 * Starts the oldest return that waited for the end of a Tutor turn of this session, if nothing else is active or open.
 * Caller holds the project lock and has just ended the turn that was active. It also takes the queued messages.
 */
export async function startDeferredExerciseReturn(client: PoolClient, sessionId: string, now: Date): Promise<string | null> {
  const due = await client.query<{ trigger_key: string; exercise_id: string }>(
    `SELECT d.trigger_key, d.exercise_id FROM tutor_deferred_returns d JOIN learning_sessions s ON s.id=d.session_id AND s.status='active'
     JOIN exercise_administrations a ON a.id=d.exercise_id
     WHERE d.session_id=$1 AND NOT ${exerciseLeftBehind('a')}
       AND NOT EXISTS (SELECT 1 FROM tutor_turns WHERE session_id=$1 AND status IN ('accepted','running'))
       AND NOT EXISTS (SELECT 1 FROM exercise_administrations WHERE project_id=s.project_id
         AND (session_id=$1 OR (session_id IS NULL AND NOT ${concludedRunTrial('exercise_administrations')})) AND evaluation_status IN ('awaiting_answer','pending')
         AND NOT ${exerciseLeftBehind('exercise_administrations')})
     ORDER BY d.created_at, d.trigger_key LIMIT 1`, [sessionId]);
  const next = due.rows[0];
  if (!next) return null;
  await client.query('DELETE FROM tutor_deferred_returns WHERE trigger_key=$1', [next.trigger_key]);
  const row = await findReturnTarget(client, next.exercise_id);
  return row ? insertReturnTurn(client, row, next.exercise_id, next.trigger_key, now) : null;
}

/**
 * A suspended session is resumed (caller holds the project lock, the session is already active): the conversation gets the
 * «Ripresa · in pausa dal …» point at its end and the Tutor's first short turn, which also takes the queued messages.
 * What the learner left half done comes first: an exercise still open, or whose difficulty question is still open, holds the
 * turn until its outcome. Otherwise the oldest outcome that arrived while the learner was elsewhere is commented (the others
 * wait their turn) or, with none, the turn is a plain resumption. Without an acknowledged Tutor model no turn starts.
 */
export async function resumeTutorSession(client: PoolClient, input: { projectId: string; accountId: string; sessionId: string; suspendedAt: Date | null; activationVersion: number; now: Date; kind?: 'study' | 'review' }): Promise<string | null> {
  const { projectId, accountId, sessionId, now } = input;
  const resumptionId = randomUUID();
  await client.query(
    `INSERT INTO tutor_resumptions (id, project_id, session_id, seq, suspended_at, resumed_at)
     VALUES ($1,$2,$3,(SELECT COALESCE(max(seq),0)+1 FROM project_events WHERE project_id=$2),$4,$5)`,
    [resumptionId, projectId, sessionId, input.suspendedAt ?? now, now]);
  // A turn still running from before the break can no longer commit (the focus moved): it is closed so the first turn of the resumption can start.
  await supersedeActiveTutorTurns(client, projectId, now);
  const disclosure = await getCurrentProviderDisclosure(client, 'tutor', true);
  if (!disclosure) return null;
  const open = await client.query(
    `SELECT 1 FROM exercise_administrations WHERE project_id=$1 AND (session_id=$2 OR (session_id IS NULL AND NOT ${concludedRunTrial('exercise_administrations')}))
       AND (evaluation_status IN ('awaiting_answer','pending') OR (evaluation_status='evaluated' AND difficulty_status='pending')) AND NOT ${exerciseLeftBehind('exercise_administrations')}`, [projectId, sessionId]);
  if (open.rowCount || await exerciseInFlight(client, projectId, sessionId)) return null;
  // T21: a review resumes in the same conversation with its separator, without an opening of the Tutor (the code leads its rhythm,
  // V05); the messages left queued when the learner went elsewhere are read now, by one ordinary turn.
  if (input.kind === 'review') {
    const queued = await deliverQueuedTutorMessages(client, sessionId, now);
    if (queued) await publishStartedTurn(client, projectId, sessionId, queued, now);
    return queued;
  }
  const row: ReturnTarget = { project_id: projectId, account_id: accountId, session_id: sessionId, activation_version: input.activationVersion };
  // An outcome is commented once: a turn that was closed by a break before it answered did not comment it, so it is due again under a new key.
  // The outcome turns of an exercise are found by exercise and kind, whatever their key (a «Riprova» is `outcome:retry:<turnId>`).
  const late = await client.query<{ id: string; attempted: boolean }>(
    `SELECT a.id, EXISTS (SELECT 1 FROM tutor_turns t WHERE t.exercise_id=a.id AND t.trigger_key LIKE 'outcome:%') AS attempted
     FROM exercise_administrations a
     WHERE a.session_id=$1 AND a.evaluation_status='evaluated' AND a.difficulty_status<>'pending' AND NOT ${exerciseLeftBehind('a')}
       -- An exercise the Tutor started, one whose return was started, or one whose return was stored (TAUGHT: an outcome that arrived while
       -- the session was suspended or a turn was running); a side-panel outcome from before every exercise had a return is history.
       AND (a.tutor_turn_id IS NOT NULL OR EXISTS (SELECT 1 FROM tutor_turns t WHERE t.exercise_id=a.id AND t.trigger_key LIKE 'outcome:%')
         OR EXISTS (SELECT 1 FROM tutor_deferred_returns d WHERE d.exercise_id=a.id AND d.trigger_key LIKE 'outcome:%'))
       AND NOT EXISTS (SELECT 1 FROM tutor_turns t WHERE t.exercise_id=a.id AND t.trigger_key LIKE 'outcome:%' AND (t.status='completed' OR t.stopped_by_learner))
     ORDER BY a.shown_at, a.id`, [sessionId]);
  const keyOf = (outcome: { id: string; attempted: boolean }) => outcome.attempted ? `outcome:${outcome.id}:resumed:${resumptionId}` : `outcome:${outcome.id}`;
  // The stored returns of these outcomes are consumed here: the first is commented now, the others are stored again in order.
  await client.query("DELETE FROM tutor_deferred_returns WHERE session_id=$1 AND trigger_key LIKE 'outcome:%' AND exercise_id = ANY($2::uuid[])", [sessionId, late.rows.map((outcome) => outcome.id)]);
  const [first, ...rest] = late.rows;
  for (const other of rest) {
    await client.query(
      'INSERT INTO tutor_deferred_returns (trigger_key, session_id, exercise_id, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT (trigger_key) DO NOTHING',
      [keyOf(other), sessionId, other.id, now]);
  }
  return first ? insertReturnTurn(client, row, first.id, keyOf(first), now) : insertReturnTurn(client, row, null, `resume:${resumptionId}`, now);
}

/**
 * ONECHAT: the active study chat moves to another node (caller holds the project lock and has bumped the project's activation version to
 * `activationVersion`). The log gets the point where the new section starts (`tutor_node_changes`), the chat's node becomes the
 * destination, and a Tutor turn still running on the node left can no longer commit. The Tutor opens the new section as it opens a new
 * chat: `start_tutor`, accepted once per section. `turnId`: the Tutor turn whose `open_node` moved the chat, already completed.
 */
export async function moveChatToNode(client: PoolClient, input: { projectId: string; sessionId: string; fromNodeId: string; toNodeId: string; by: 'learner' | 'tutor'; turnId?: string; activationVersion: number; now: Date }): Promise<string> {
  const { projectId, sessionId, now } = input;
  // First, so that what it publishes precedes the new section. The return of an outcome it cuts short stays due (its exercise is now left behind).
  const cut = await client.query<{ exercise_id: string }>(
    "SELECT exercise_id FROM tutor_turns WHERE session_id=$1 AND status IN ('accepted','running') AND exercise_id IS NOT NULL AND trigger_key LIKE 'outcome:%'", [sessionId]);
  await supersedeActiveTutorTurns(client, projectId, now);
  for (const { exercise_id: exerciseId } of cut.rows) {
    await client.query('INSERT INTO tutor_deferred_returns (trigger_key, session_id, exercise_id, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT (trigger_key) DO NOTHING',
      [`outcome:${exerciseId}:moved:${randomUUID()}`, sessionId, exerciseId, now]);
  }
  // Its id goes in the `session_switched` of the move (`refs.nodeChangeId`): a move is no start of a session (return metric).
  const changeId = randomUUID();
  await client.query(
    `INSERT INTO tutor_node_changes (id, project_id, session_id, seq, node_id, previous_node_id, changed_by, turn_id, changed_at)
     VALUES ($1,$2,$3,(SELECT COALESCE(max(seq),0)+1 FROM project_events WHERE project_id=$2),$4,$5,$6,$7,$8)`,
    [changeId, projectId, sessionId, input.toNodeId, input.fromNodeId, input.by, input.turnId ?? null, now]);
  await client.query('UPDATE learning_sessions SET node_id = $2, activation_version = $3 WHERE id = $1', [sessionId, input.toNodeId, input.activationVersion]);
  // Back on a node with an outcome left behind there: its comment opens the section (the oldest; the others wait their turn).
  await startDeferredExerciseReturn(client, sessionId, now);
  return changeId;
}

/** The exercise could not be administered (no suitable item and no generation): the held messages go to a normal turn. */
export async function releaseQueuedAfterUnavailableExercise(client: PoolClient, sessionId: string, now: Date): Promise<string | null> {
  const turnId = await deliverQueuedTutorMessages(client, sessionId, now);
  if (!turnId) return null;
  const project = await client.query<{ project_id: string }>('SELECT project_id FROM tutor_turns WHERE id=$1', [turnId]);
  await publishStartedTurn(client, project.rows[0]!.project_id, sessionId, turnId, now);
  return turnId;
}

async function publishStartedTurn(client: PoolClient, projectId: string, sessionId: string, turnId: string, now: Date): Promise<void> {
  await appendProjectEvent(client, { projectId, sessionId, type: 'conversation_updated', now, refs: { projectId, sessionId, turnId }, data: await readConversation(client, projectId, sessionId) });
  // Delivered to every web instance: the turn is claimed once, so a redelivery cannot comment twice.
  await client.query("SELECT pg_notify('mentat_tutor_turns', $1)", [turnId]);
}

export async function stopTutor(pool: Pool, input: { accountId: string; projectId: string; commandId: string; sessionId: string; turnId: string; expectedActivationVersion: number; now: Date }): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, sessionId, turnId, expectedActivationVersion, now } = input;
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'stop_turn', payload: { sessionId, turnId, expectedActivationVersion }, now }, async (scope) => {
    const project = await scope.client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id=$1', [projectId]);
    const version = project.rows[0]!.activation_version;
    if (version !== expectedActivationVersion) return { kind: 'stale', currentVersion: version };
    const turn = await scope.client.query<{ status: string }>(
      `SELECT t.status FROM tutor_turns t JOIN learning_sessions s ON s.id=t.session_id
       WHERE t.id=$1 AND t.session_id=$2 AND t.project_id=$3 AND s.status='active'`, [turnId, sessionId, projectId]);
    const row = turn.rows[0];
    if (!row) return { kind: 'not_found' };
    const refs: Record<string, string> = { projectId, sessionId, turnId };
    let seq: number;
    const open = row.status === 'accepted' || row.status === 'running';
    if (open) {
      await scope.client.query("UPDATE tutor_turns SET status='failed',stopped_by_learner=true,completed_at=$2,provider_wait_ms=NULL WHERE id=$1", [turnId, now]);
      const entryId = randomUUID();
      refs.entryId = entryId;
      await scope.client.query(
        `INSERT INTO tutor_entries (id,session_id,project_id,turn_id,seq,author,text,interrupted,stopped_by_learner)
         VALUES ($1,$2,$3,$4,(SELECT COALESCE(max(seq),0)+1 FROM project_events WHERE project_id=$3),'tutor',
           COALESCE((SELECT partial_text FROM provider_attempts WHERE tutor_turn_id=$4 AND NOT partial_text_retracted ORDER BY attempt_number DESC LIMIT 1),''),true,true)`,
        [entryId, sessionId, projectId, turnId]);
      await scope.client.query("UPDATE provider_attempts SET status='failed',attempt_class='failed',cause='stopped',completed_at=$2 WHERE tutor_turn_id=$1 AND status='sending'", [turnId, now]);
      const nextTurnId = await startDeferredExerciseReturn(scope.client, sessionId, now) ?? await deliverQueuedTutorMessages(scope.client, sessionId, now);
      if (nextTurnId) refs.nextTurnId = nextTurnId;
      const event = await appendProjectEvent(scope.client, { projectId, sessionId, type: 'conversation_updated', now, causedBy: commandId, refs, data: await readConversation(scope.client, projectId, sessionId) });
      seq = event.seq;
    } else {
      const latest = await scope.client.query<{ seq: number }>('SELECT max(seq)::int AS seq FROM project_events WHERE project_id=$1', [projectId]);
      seq = latest.rows[0]!.seq;
    }
    const receipt = { status: 'completed', commandId, projectId, refs, seq, completedAt: now.toISOString(), result: open ? 'risposta interrotta: fermata da te' : 'turno già concluso' };
    await storeCommand(scope, receipt, seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}
