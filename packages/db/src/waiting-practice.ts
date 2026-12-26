import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { scoreClosedAnswer, type ExerciseItem } from '@mentat/engine';
import type { LearnerExerciseItem, WaitingPractice, WaitingPracticeRequest } from '@mentat/contract';
import { abandonedTrial } from './abandoned-trial';
import { appendProjectEvent, canonicalJson, completedReceipt, learnerItem, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { readLastExercise } from './exercise-administration';
import { isProjectArchived } from './object-lifecycle';
import { readCoveredTargetIds } from './target-coverage';
import { exerciseLeftBehind } from './tutor-conversation';
import { accountNow } from './test-qa';
import { instanceClock } from '../../instance/src/clock';

/**
 * §15.8.20 «Mentre aspetti»: ungraded level-1 questions while the learner waits for the Tutor turn they started. Practice only: nothing
 * here writes evidence, attempts, administrations, ratings, memory, coverage, review plans or session progress, calls a model or starts a
 * turn. A row points to the immutable admitted preparation it shows; it keeps no answer, no solution and no free text.
 */

type Queryable = Pool | PoolClient;
type Outcome = 'pass' | 'partial' | 'fail';
interface RoadmapTarget { id: string; revision: string; conceptId: string }

const SUPPORTED_TYPES = ['multiple_choice', 'true_false', 'matching', 'completion'] as const;

/** An open trial of the project's own exercises (graded): its item is never shown, scored or solved here meanwhile. */
const OPEN_TRIAL = (a: string) => `(${a}.evaluation_status IN ('awaiting_answer', 'pending') AND NOT ${abandonedTrial(a)})`;

interface SessionContext {
  readonly status: string;
  readonly kind: string;
  readonly enabled: boolean;
  /** The turn the learner started and still waits for, if any; an automatic return of an exercise is not one. */
  readonly waitingTurnId: string | null;
  /** A graded trial or an assessment run is open: no new question opens. */
  readonly blocked: boolean;
}

async function readSessionContext(client: Queryable, input: { accountId: string; projectId: string; sessionId: string }): Promise<SessionContext | null> {
  const found = await client.query<{ status: string; kind: string; enabled: boolean; waiting_turn_id: string | null; blocked: boolean }>(
    `SELECT s.status, s.kind,
       COALESCE((SELECT sp.waiting_enabled FROM study_preferences sp WHERE sp.project_id = p.id), true) AS enabled,
       (SELECT t.id FROM tutor_turns t WHERE t.session_id = s.id AND t.status IN ('accepted', 'running') AND t.activation_version = p.activation_version
          AND t.teach_back_entry_id IS NULL AND EXISTS (SELECT 1 FROM tutor_entries e WHERE e.turn_id=t.id AND e.author='learner' AND e.delivery_status='delivered') LIMIT 1) AS waiting_turn_id,
       (EXISTS (SELECT 1 FROM exercise_administrations a WHERE a.project_id = p.id
          AND (${OPEN_TRIAL('a')} OR (a.evaluation_status = 'evaluated' AND a.difficulty_status = 'pending')) AND NOT ${exerciseLeftBehind('a')})
        OR EXISTS (SELECT 1 FROM assessment_runs r WHERE r.project_id = p.id AND r.status = 'running')) AS blocked
     FROM learning_sessions s JOIN projects p ON p.id = s.project_id
     WHERE s.id = $1 AND s.project_id = $2 AND p.account_id = $3`,
    [input.sessionId, input.projectId, input.accountId]);
  const row = found.rows[0];
  return row ? { status: row.status, kind: row.kind, enabled: row.enabled, waitingTurnId: row.waiting_turn_id, blocked: row.blocked } : null;
}

async function readTargets(client: Queryable, projectId: string): Promise<RoadmapTarget[]> {
  const roadmap = await client.query<{ proposal: { targets?: RoadmapTarget[] } }>(`SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId]);
  return roadmap.rows[0]?.proposal.targets ?? [];
}

interface CurrentQuestion {
  readonly id: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly ordinal: number;
  readonly status: 'open' | 'checked' | 'skipped' | 'discarded';
  readonly outcome: Outcome | null;
  readonly item: ExerciseItem;
  /** Still fit to show and score: item not retired, its target revision current and not under review, not in an open graded trial. */
  readonly usable: boolean;
  /** Its item is in an open graded trial now: no solution is shown. */
  readonly overlaps: boolean;
}

/** The session's latest question, which is its current one. */
async function readCurrent(client: Queryable, projectId: string, sessionId: string): Promise<CurrentQuestion | null> {
  const found = await client.query<{ id: string; turn_id: string; item_id: string; ordinal: number; status: CurrentQuestion['status']; outcome: Outcome | null;
    final_item: ExerciseItem; target_id: string; target_revision: string; held: boolean; overlaps: boolean }>(
    `SELECT w.id, w.turn_id, w.item_id, w.ordinal, w.status, w.outcome, p.final_item, p.target_id, p.target_revision,
       (EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id)
        OR EXISTS (SELECT 1 FROM target_reviews tr WHERE tr.project_id = p.project_id AND tr.target_id = p.target_id AND tr.target_revision = p.target_revision AND tr.level = p.level)) AS held,
       EXISTS (SELECT 1 FROM exercise_administrations a WHERE a.project_id = w.project_id AND a.item->>'itemId' = w.item_id AND ${OPEN_TRIAL('a')}) AS overlaps
     FROM waiting_practices w JOIN exercise_preparations p ON p.work_id = w.work_id
     WHERE w.session_id = $1 AND w.project_id = $2 ORDER BY w.ordinal DESC LIMIT 1`, [sessionId, projectId]);
  const row = found.rows[0];
  if (!row) return null;
  const current = (await readTargets(client, projectId)).some((target) => target.id === row.target_id && String(target.revision) === row.target_revision);
  return { id: row.id, turnId: row.turn_id, itemId: row.item_id, ordinal: Number(row.ordinal), status: row.status, outcome: row.outcome, item: row.final_item,
    usable: current && !row.held && !row.overlaps, overlaps: row.overlaps };
}

/**
 * The next question for the session: a validated level-1 study item of the pool with no memory measurement and a closed answer, on a
 * covered target, at the target's approved revision, not retired, not under review, not in an open graded
 * trial, never the item of the last question of the session nor of the project's last exercise. Earliest due target first, then least recently shown, then roadmap order.
 */
async function selectQuestion(client: Queryable, projectId: string, sessionId: string, now: Date): Promise<{ workId: string; itemId: string } | null> {
  const targets = await readTargets(client, projectId);
  if (targets.length === 0) return null;
  const covered = await readCoveredTargetIds(client, projectId, now);
  const studied = new Map(targets.map((target, index) => [target.id, { target, index }] as const)
    .filter(([, { target }]) => covered.has(target.id)));
  if (studied.size === 0) return null;
  const pool = await client.query<{ work_id: string; item_id: string; target_id: string; target_revision: string; practice_only: boolean; material: string; final_item: ExerciseItem }>(
    `SELECT p.work_id, p.item_id, p.target_id, p.target_revision, p.final_item,
            practice_material(p.final_item)::text AS material, x.work_id IS NULL AS practice_only
     FROM exercise_preparations p LEFT JOIN assessment_pool x ON x.work_id=p.work_id
     WHERE p.project_id = $1 AND p.status = 'admitted' AND p.purpose = 'study' AND p.level = 1 AND p.final_item IS NOT NULL AND p.item_id IS NOT NULL
       AND p.target_id = ANY($2::text[])
       AND p.final_item->>'status' = 'validated' AND p.final_item->>'memoryMeasurement' = 'none' AND p.final_item->>'type' = ANY($3::text[])
       AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id)
       AND NOT EXISTS (SELECT 1 FROM target_reviews tr WHERE tr.project_id = p.project_id AND tr.target_id = p.target_id AND tr.target_revision = p.target_revision AND tr.level = p.level)
       AND NOT EXISTS (SELECT 1 FROM exercise_administrations a WHERE a.project_id = p.project_id AND a.item->>'itemId' = p.item_id AND ${OPEN_TRIAL('a')})
     ORDER BY p.completed_at,p.work_id`,
    [projectId, [...studied.keys()], SUPPORTED_TYPES]);
  const lastExercise = await readLastExercise(client, projectId);
  const shown = await client.query<{ item_id: string; last: number; latest: boolean }>(
    `SELECT item_id, max(ordinal) AS last, max(ordinal) = (SELECT max(ordinal) FROM waiting_practices WHERE session_id = $1) AS latest
     FROM waiting_practices WHERE session_id = $1 GROUP BY item_id`, [sessionId]);
  const lastShown = new Map(shown.rows.map((row) => [row.item_id, Number(row.last)]));
  const previous = shown.rows.find((row) => row.latest)?.item_id;
  const memory = await client.query<{ target_id: string; target_revision: string; status: string | null; due_at: string | null }>(
    `SELECT target_id, target_revision, memory->>'status' AS status, memory->>'dueAt' AS due_at FROM target_memory_states WHERE project_id = $1`, [projectId]);
  const dueAt = new Map(memory.rows.filter((row) => row.status === 'scheduled' && row.due_at).map((row) => [`${row.target_id}\u0000${row.target_revision}`, Date.parse(row.due_at!)]));
  // Protect all copies of the first assessable question for each target, even on a different target.
  const reserved = new Map<string, string>();
  const current = pool.rows.filter((row) => {
    const entry = studied.get(row.target_id);
    if (!entry || String(entry.target.revision) !== row.target_revision || row.final_item.level !== 1 || row.item_id === lastExercise?.itemId) return false;
    if (!row.practice_only && !reserved.has(row.target_id)) reserved.set(row.target_id, row.material);
    return true;
  });
  const protectedMaterial = new Set(reserved.values());
  const candidates = current
    .filter((row) => {
      if (protectedMaterial.has(row.material)) return false;
      return (row.final_item.type !== 'completion' || row.final_item.spaces.every((space) => space.options && space.options.length > 0))
        && row.item_id !== previous;
    })
    .map((row) => ({ row, shown: lastShown.get(row.item_id) ?? 0, due: dueAt.get(`${row.target_id}\u0000${row.target_revision}`) ?? Number.POSITIVE_INFINITY, order: studied.get(row.target_id)!.index }));
  candidates.sort((a, b) => a.due - b.due || a.shown - b.shown || a.order - b.order
    || (a.row.item_id < b.row.item_id ? -1 : a.row.item_id > b.row.item_id ? 1 : 0));
  const chosen = candidates[0]?.row;
  return chosen ? { workId: chosen.work_id, itemId: chosen.item_id } : null;
}

/** A new question can open now for the turn `turnId`: active study session, the learner waits for that turn, no graded trial, an item left. */
async function canOpen(client: Queryable, projectId: string, sessionId: string, context: SessionContext, turnId: string | undefined, now: Date): Promise<boolean> {
  if (!context.enabled || context.status !== 'active' || context.kind !== 'study' || context.blocked || !context.waitingTurnId) return false;
  if (turnId !== undefined && turnId !== context.waitingTurnId) return false;
  return (await selectQuestion(client, projectId, sessionId, now)) !== null;
}

/** A stable order of the item's choices for one question, so that a reload shows the same question and nothing about it is stored. */
function arranged(item: ExerciseItem, practiceId: string): ExerciseItem {
  const order = <T extends { id: string }>(values: readonly T[]): T[] => values
    .map((value) => ({ value, key: createHash('sha256').update(`${practiceId}:${value.id}`).digest('hex') }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ value }) => value);
  if (item.type === 'multiple_choice' || item.type === 'true_false') return { ...item, options: order(item.options) };
  if (item.type === 'matching') return { ...item, leftItems: order(item.leftItems), rightOptions: order(item.rightOptions) };
  if (item.type === 'completion') return { ...item, spaces: item.spaces.map((space) => space.options ? { ...space, options: order(space.options) } : space) };
  return item;
}

function shownItem(item: ExerciseItem, practiceId: string): LearnerExerciseItem {
  return learnerItem(arranged(item, practiceId)) as LearnerExerciseItem;
}

const OUTCOME_TEXT: Record<Outcome, string> = { pass: 'Corretto.', partial: 'In parte corretto.', fail: 'Non corretto.' };

/** The short feedback of a checked question, from the item and the outcome only (the answer is not kept). No solution while its item is in a graded trial. */
function feedback(item: ExerciseItem, outcome: Outcome, revealSolution: boolean): string {
  if (outcome === 'pass' || !revealSolution) return OUTCOME_TEXT[outcome];
  const quoted = (text: string) => `«${text}»`;
  switch (item.type) {
    case 'multiple_choice':
    case 'true_false': {
      const correct = item.options.filter((option) => option.correct).map((option) => quoted(option.text));
      return `${OUTCOME_TEXT[outcome]} ${correct.length > 1 ? 'Le risposte corrette sono' : 'La risposta corretta è'} ${correct.join(', ')}.`;
    }
    case 'matching': {
      const right = new Map(item.rightOptions.map((option) => [option.id, option.text]));
      return `${OUTCOME_TEXT[outcome]} Gli abbinamenti corretti sono: ${item.leftItems.map((left) => `${quoted(left.text)} con ${quoted(right.get(left.correctOptionId) ?? '')}`).join('; ')}.`;
    }
    case 'completion':
      return `${OUTCOME_TEXT[outcome]} ${item.spaces.length > 1 ? 'Le parole corrette sono' : 'La parola corretta è'} ${item.spaces.map((space) => quoted(space.acceptedAnswers[0]!)).join(', ')}.`;
    default:
      return OUTCOME_TEXT[outcome];
  }
}

/**
 * The session's current question for its owner. An open question stays until it is answered or skipped, also after its turn ended; the
 * feedback of a checked one only for the turn it was asked in (`turnId`, else the turn the learner waits for). Undefined only when the
 * session is not the account's or does not exist.
 */
export async function readWaitingPractice(pool: Pool, input: { accountId: string; projectId: string; sessionId: string; turnId?: string }): Promise<WaitingPractice | undefined> {
  const context = await readSessionContext(pool, input);
  if (!context) return undefined;
  if (context.blocked || !context.enabled || context.status !== 'active' || context.kind !== 'study' || await isProjectArchived(pool, input.projectId)) return { state: 'idle', available: false };
  const current = await readCurrent(pool, input.projectId, input.sessionId);
  if (current?.status === 'open' && current.usable) return { state: 'question', practiceId: current.id, turnId: current.turnId, item: shownItem(current.item, current.id) };
  const available = await canOpen(pool, input.projectId, input.sessionId, context, input.turnId, await accountNow(pool, input.accountId, instanceClock().now()));
  if (current?.status === 'checked' && current.outcome && current.turnId === (input.turnId ?? context.waitingTurnId)) {
    return { state: 'checked', practiceId: current.id, turnId: current.turnId, item: shownItem(current.item, current.id), outcome: current.outcome,
      explanation: feedback(current.item, current.outcome, !current.overlaps), available };
  }
  return { state: 'idle', available };
}

function conflict(conflictType: string, factId: string, message: string): CommandOutcome {
  return { kind: 'conflict', conflictType, factId, message };
}

/** A command that changed nothing: its receipt is kept for its replay, no fact is published. */
async function unchanged(scope: CommandScope, practiceId: string, sessionId: string): Promise<CommandOutcome> {
  const seq = Number((await scope.client.query<{ seq: number }>('SELECT COALESCE(max(seq), 0) AS seq FROM project_events WHERE project_id = $1', [scope.projectId])).rows[0]?.seq ?? 0);
  const receipt = completedReceipt(scope, { practiceId, sessionId }, seq);
  await storeCommand(scope, receipt, seq, null);
  return { kind: 'completed', receipt, queueWorkId: null };
}

/** A command that changed the session's question: one confirmed fact, then its receipt. */
async function changed(scope: CommandScope, practiceId: string, sessionId: string): Promise<CommandOutcome> {
  const event = await appendProjectEvent(scope.client, { projectId: scope.projectId, sessionId, type: 'waiting_practice_changed', now: scope.now, causedBy: scope.commandId,
    refs: { sessionId }, data: { practiceId } });
  const receipt = completedReceipt(scope, { practiceId, sessionId }, event.seq);
  await storeCommand(scope, receipt, event.seq, null);
  return { kind: 'completed', receipt, queueWorkId: null };
}

/**
 * «Mentre aspetti»: open a question, skip it, or answer it. Under the project lock, in one transaction, with the command's replay. The
 * answer is scored by the closed scorer and dropped: only the outcome is kept, and the command keeps no answer either (a replay of the
 * same command returns its first receipt). A skip is no attempt and no failure.
 */
export async function changeWaitingPractice(pool: Pool, input: WaitingPracticeRequest & { accountId: string; projectId: string; now: Date }): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, sessionId, turnId, now } = input;
  const payload = { action: input.action, sessionId, turnId, ...(input.action === 'open' ? {} : { practiceId: input.practiceId }),
    ...(input.action === 'answer' ? { digest: createHash('sha256').update(canonicalJson(input.answer)).digest('hex') } : {}) };
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'waiting_practice', payload, now }, async (scope) => {
    const { client } = scope;
    const context = await readSessionContext(client, { accountId, projectId, sessionId });
    if (!context) return { kind: 'not_found' };
    if (context.status !== 'active' || context.kind !== 'study') return conflict('session_not_active', sessionId, 'Le domande di allenamento sono solo nella sessione di studio attiva.');
    if (!context.enabled) return conflict('waiting_practice_disabled', projectId, 'Le domande durante l’attesa sono disattivate per questo progetto.');
    const current = await readCurrent(client, projectId, sessionId);

    if (input.action === 'open') {
      if (context.waitingTurnId !== turnId) return conflict('turn_not_waiting', turnId, 'Una nuova domanda si apre solo mentre aspetti la risposta del Tutor alla tua richiesta.');
      if (context.blocked) return conflict('graded_trial_open', sessionId, 'Durante una prova valutata non si aprono domande di allenamento.');
      if (current?.status === 'open' && current.usable) return unchanged(scope, current.id, sessionId);
      const next = await selectQuestion(client, projectId, sessionId, now);
      if (!next) return conflict('waiting_practice_exhausted', sessionId, 'Per ora non ci sono altre domande di allenamento.');
      if (current?.status === 'open') await client.query("UPDATE waiting_practices SET status = 'discarded', closed_at = $2 WHERE id = $1", [current.id, now]);
      const practiceId = randomUUID();
      await client.query(
        `INSERT INTO waiting_practices (id, project_id, session_id, turn_id, work_id, item_id, ordinal, status, opened_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', $8)`,
        [practiceId, projectId, sessionId, turnId, next.workId, next.itemId, (current?.ordinal ?? 0) + 1, now]);
      return changed(scope, practiceId, sessionId);
    }

    if (!current || current.id !== input.practiceId || current.turnId !== turnId) {
      const known = await client.query('SELECT 1 FROM waiting_practices WHERE id = $1 AND session_id = $2', [input.practiceId, sessionId]);
      return known.rowCount ? { kind: 'stale', currentVersion: current?.ordinal ?? 0 } : { kind: 'not_found' };
    }
    if (current.status !== 'open') {
      const repeated = input.action === 'skip' && current.status === 'skipped';
      return repeated ? unchanged(scope, current.id, sessionId) : conflict('waiting_practice_closed', current.id, 'Questa domanda è già conclusa.');
    }
    if (!current.usable) return conflict('waiting_practice_unavailable', current.id, 'Questa domanda non è più disponibile.');
    if (input.action === 'skip') {
      await client.query("UPDATE waiting_practices SET status = 'skipped', closed_at = $2 WHERE id = $1", [current.id, now]);
      return changed(scope, current.id, sessionId);
    }
    if (context.blocked) return conflict('graded_trial_open', sessionId, 'Puoi finire l’allenamento dopo la prova valutata.');
    let outcome: Outcome = 'fail';
    if (input.answer.kind === 'answer') {
      const scored = scoreClosedAnswer(current.item, input.answer.response);
      if (scored.status === 'invalid_answer') return { kind: 'invalid_answer', message: 'La risposta non corrisponde a questa domanda.' };
      if (scored.status !== 'scored') return conflict('waiting_practice_unavailable', current.id, 'Questa domanda non è più disponibile.');
      outcome = scored.outcome;
    }
    await client.query(`INSERT INTO practice_only_items(work_id) SELECT work_id FROM waiting_practices WHERE id=$1
      ON CONFLICT DO NOTHING`, [current.id]);
    await client.query("UPDATE waiting_practices SET status = 'checked', outcome = $2, closed_at = $3 WHERE id = $1", [current.id, outcome, now]);
    return changed(scope, current.id, sessionId);
  });
}
