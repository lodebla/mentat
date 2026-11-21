import { randomInt, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { calculateEloPrediction, selectProductiveExercise, type ExerciseItem } from '@mentat/engine';
import { appendProjectEvent, buildExerciseView, completedReceipt, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { readCurrentEloState } from './elo-state';
import { readEvidenceValidityEvents, readProjectEvidence } from './learning-progress';
import { requestExercisePreparation } from './exercise-preparations';

function shuffled<T>(values: readonly T[]): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

function shuffleItem(item: ExerciseItem): ExerciseItem {
  if (item.type === 'multiple_choice' || item.type === 'true_false') return { ...item, options: shuffled(item.options) };
  if (item.type === 'matching') return { ...item, leftItems: shuffled(item.leftItems), rightOptions: shuffled(item.rightOptions) };
  if (item.type === 'completion') return { ...item, spaces: item.spaces.map((space) => space.options ? { ...space, options: shuffled(space.options) } : space) };
  return item;
}

interface AdministrationInput {
  accountId: string; projectId: string; commandId: string; targetId: string; level: 1 | 2 | 3; now: Date; testOut?: boolean;
  /** Pretest or test-out run that owns this administration; never a learning session. */
  assessmentRunId?: string;
}

export async function administerExercise(pool: Pool, input: AdministrationInput): Promise<CommandOutcome> {
  const payload = { targetId: input.targetId, level: input.level, ...(input.testOut ? { testOut: true } : {}) };
  return runCommand(pool, { ...input, commandType: 'administer_exercise', payload }, async (scope) => {
    const activeTurn = await scope.client.query<{ id: string }>("SELECT id FROM tutor_turns WHERE project_id = $1 AND status IN ('accepted', 'running') LIMIT 1", [input.projectId]);
    if (activeTurn.rows[0]) return { kind: 'conflict', conflictType: 'tutor_turn_active', factId: activeTurn.rows[0].id, message: 'Wait for the tutor turn to finish before starting an exercise.' };
    // A test-out has no session: an open sessionless trial is the one to answer, never to hide behind a second one.
    const openTrial = input.testOut
      ? await scope.client.query<{ id: string }>("SELECT id FROM exercise_administrations WHERE project_id = $1 AND session_id IS NULL AND evaluation_status IN ('awaiting_answer', 'pending') ORDER BY shown_at DESC, id DESC LIMIT 1", [input.projectId])
      : null;
    if (openTrial?.rows[0]) return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: openTrial.rows[0].id, message: 'Answer the open trial before starting another.' };
    return administerExerciseInTransaction(scope, input);
  });
}

interface DecisionInput extends AdministrationInput { conceptId?: string; sessionId?: string | null }

/** Reads only: target, session, level and the engine's selection for this request. */
async function decideAdministration(client: CommandScope['client'], input: DecisionInput) {
    const roadmap = await client.query<{ version: number; proposal: { targets: { id: string; revision: string; conceptId: string; statement: string; requiredLevel: 1 | 2 | 3 }[] } }>(
      `SELECT version, proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [input.projectId],
    );
    const target = roadmap.rows[0]?.proposal.targets.find((entry) => entry.id === input.targetId && (!input.conceptId || entry.conceptId === input.conceptId));
    if (!target) return { conflict: { kind: 'conflict', conflictType: 'target_unavailable', factId: input.projectId, message: 'An approved target is required.' } satisfies CommandOutcome };
    const session = await client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [input.projectId]);
    const sessionId = input.testOut ? null : input.sessionId === undefined ? session.rows[0]?.id ?? null : input.sessionId;
    const level = input.testOut ? target.requiredLevel : input.level;
    // A retired item stays in the list as retired (its version may be referenced by evidence) and is never a candidate.
    const poolItems = await client.query<{ final_item: ExerciseItem; retired: boolean }>(
      `SELECT p.final_item, EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id) AS retired
       FROM exercise_preparations p WHERE p.project_id = $1 AND p.status = 'admitted' AND p.final_item IS NOT NULL`, [input.projectId],
    );
    const evidence = await readProjectEvidence(client, input.projectId);
    const previous = await client.query<{ item: ExerciseItem }>(
      `SELECT item FROM exercise_administrations WHERE project_id = $1 ORDER BY shown_at DESC, id DESC LIMIT 1`, [input.projectId],
    );
    const ratingState = await readCurrentEloState(client, { projectId: input.projectId, targetId: target.id, targetRevision: target.revision, level });
    const decision = selectProductiveExercise({ targetId: target.id, targetRevision: target.revision, level, source: input.conceptId ? 'tutor_study' : 'code_selected', now: input.now,
      items: poolItems.rows.map(({ final_item, retired }) => ({ item: retired ? { ...final_item, status: 'retired' as const } : final_item, poolItemVersion: String(final_item.version) })), evidence, validityEvents: await readEvidenceValidityEvents(client, input.projectId), learnerMessages: [], learnerRequest: null,
      lastExercise: previous.rows[0] ? { itemId: previous.rows[0].item.itemId, sequence: 0 } : null, helpSinceEvidence: [], memory: null, eloRating: ratingState?.rating ?? null });
    return { roadmapVersion: roadmap.rows[0]!.version, target, sessionId, level, ratingState, decision };
}

/**
 * Caller holds the project lock. The Tutor passes storeReceipt=false to preserve its accepted receipt.
 * `tutorTurnId`: the Tutor turn whose `exercise` action started this administration; its outcome or failure starts the next Tutor turn.
 * `causedBy` null: no learner command caused it.
 */
export async function administerExerciseInTransaction(scope: CommandScope, input: AdministrationInput & { conceptId?: string; sessionId?: string | null; preparationCompleted?: boolean; tutorTurnId?: string; causedBy?: string | null }, storeReceipt = true): Promise<CommandOutcome> {
    const causedBy = input.causedBy === undefined ? input.commandId : input.causedBy;
    const decided = await decideAdministration(scope.client, input);
    if (decided.conflict) return decided.conflict;
    const { roadmapVersion, target, sessionId, level, ratingState, decision } = decided;
    let preparationWorkId: string | null = null;
    if (decision.status !== 'blocked' && decision.preparation && !input.preparationCompleted) {
      preparationWorkId = await requestExercisePreparation(scope.client, { ...input, target, level, roadmapVersion, priority: decision.preparation.priority, difficultyBand: decision.preparation.difficultyBand });
      if (preparationWorkId) {
        // The shared preparation keeps one continuation. Another running flow already owns it (an ordinary request, or another
        // assessment run): accepting here would never deliver this flow's question. A stopped run's continuation is dead and is replaced.
        let takeOver = false;
        if (decision.status === 'preparation_required') {
          const holder = await scope.client.query<{ administration_request: { assessmentRunId?: string } | null }>('SELECT administration_request FROM exercise_preparations WHERE work_id=$1 FOR UPDATE', [preparationWorkId]);
          const held = holder.rows[0]?.administration_request;
          const heldRunId = held?.assessmentRunId ?? null;
          if (held && heldRunId !== (input.assessmentRunId ?? null)) {
            takeOver = heldRunId !== null && (await scope.client.query("SELECT 1 FROM assessment_runs WHERE id=$1 AND status='running'", [heldRunId])).rowCount === 0;
            if (!takeOver) return { kind: 'conflict', conflictType: 'exercise_preparation_in_progress', factId: preparationWorkId, message: 'Lo stesso esercizio è già in preparazione per un’altra richiesta: riprova quando sarà pronto.' };
          }
        }
        const event = await appendProjectEvent(scope.client, { projectId: input.projectId, sessionId, type: 'exercise_preparation_requested', now: input.now, causedBy, refs: { workId: preparationWorkId }, data: { workId: preparationWorkId, targetId: target.id, level, status: 'pending' } });
        if (decision.status === 'preparation_required') {
          await scope.client.query(`UPDATE exercise_preparations SET administration_request=${takeOver ? '$2::jsonb' : 'COALESCE(administration_request,$2::jsonb)'} WHERE work_id=$1`, [preparationWorkId, JSON.stringify({ accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, targetId: target.id, level, sessionId, ...(input.assessmentRunId ? { assessmentRunId: input.assessmentRunId } : {}),
            ...(input.tutorTurnId ? { tutorTurnId: input.tutorTurnId, conceptId: input.conceptId, causedBy } : {}) })]);
          const receipt = { status: 'accepted', commandId: input.commandId, projectId: input.projectId, workId: preparationWorkId, refs: { workId: preparationWorkId }, seq: event.seq, acceptedAt: input.now.toISOString() };
          if (storeReceipt) await storeCommand(scope, receipt, event.seq, preparationWorkId);
          return { kind: 'accepted', receipt, queueWorkId: preparationWorkId };
        }
      }
    }
    if (decision.status !== 'selected') return { kind: 'conflict', conflictType: 'exercise_unavailable', factId: input.projectId, message: 'Verifica non disponibile. Prepara un nuovo esercizio oppure continua con la chat.' };
    const item = shuffleItem(decision.candidate);
    const exerciseId = randomUUID();
    const prediction = calculateEloPrediction({ predictionId: randomUUID(), predictedAt: input.now.toISOString(), item,
      difficultyBand: item.difficultyBand === 'hard' ? 'difficult' : item.difficultyBand, ...(ratingState ? { ratingState } : {}) });
    await scope.client.query(
      `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, snapshot_id, shown_at, selection_decision, elo_prediction, session_id, target_statement, assessment_run_id, tutor_turn_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14)`,
      [exerciseId, input.accountId, input.projectId, JSON.stringify(item), target.id, target.revision, item.snapshotId ?? null, input.now, JSON.stringify(decision), JSON.stringify(prediction), sessionId, target.statement, input.assessmentRunId ?? null, input.tutorTurnId ?? null],
    );
    const view = await buildExerciseView(scope.client, exerciseId);
    if (!view) throw new Error('Administration disappeared');
    const event = await appendProjectEvent(scope.client, { projectId: input.projectId, sessionId, type: 'exercise_administered', now: input.now, causedBy, refs: { exerciseId }, data: view });
    const receipt = completedReceipt(input, { exerciseId }, event.seq);
    if (storeReceipt) await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
}

/**
 * Whether an `exercise` action on this target and level would administer an item (now or after the interactive preparation it
 * starts). Runs the real selection without taking locks or writing anything: no item, work or event is left behind.
 */
export async function probeExerciseAdministration(pool: Pool, input: Omit<AdministrationInput, 'commandId'> & { conceptId: string; sessionId: string }): Promise<{ available: true } | { available: false; reason: string }> {
  const client = await pool.connect();
  try {
    const commandId = randomUUID();
    const decided = await decideAdministration(client, { ...input, commandId });
    if (decided.conflict) return { available: false, reason: decided.conflict.conflictType };
    const { decision, target, level, roadmapVersion } = decided;
    if (decision.status === 'selected') return { available: true };
    if (decision.status === 'preparation_required' && decision.preparation
      && await requestExercisePreparation(client, { ...input, commandId, target, level, roadmapVersion, priority: decision.preparation.priority, difficultyBand: decision.preparation.difficultyBand, dryRun: true })) return { available: true };
    return { available: false, reason: 'exercise_unavailable' };
  } finally {
    client.release();
  }
}
