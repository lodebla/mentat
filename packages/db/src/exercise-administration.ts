import { randomInt, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { calculateEloPrediction, selectProductiveExercise, type EloRatingState, type ExerciseItem } from '@mentat/engine';
import { appendProjectEvent, buildExerciseView, completedReceipt, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { readProjectEvidence } from './learning-progress';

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
  accountId: string; projectId: string; commandId: string; targetId: string; level: 1 | 2 | 3; now: Date;
}

export async function administerExercise(pool: Pool, input: AdministrationInput): Promise<CommandOutcome> {
  const payload = { targetId: input.targetId, level: input.level };
  return runCommand(pool, { ...input, commandType: 'administer_exercise', payload }, async (scope) => {
    const activeTurn = await scope.client.query<{ id: string }>("SELECT id FROM tutor_turns WHERE project_id = $1 AND status IN ('accepted', 'running') LIMIT 1", [input.projectId]);
    if (activeTurn.rows[0]) return { kind: 'conflict', conflictType: 'tutor_turn_active', factId: activeTurn.rows[0].id, message: 'Wait for the tutor turn to finish before starting an exercise.' };
    return administerExerciseInTransaction(scope, input);
  });
}

/** Caller holds the project lock. The Tutor passes storeReceipt=false to preserve its accepted receipt. */
export async function administerExerciseInTransaction(scope: CommandScope, input: AdministrationInput & { conceptId?: string }, storeReceipt = true): Promise<CommandOutcome> {
    const roadmap = await scope.client.query<{ proposal: { targets: { id: string; revision: string; conceptId: string; statement: string }[] } }>(
      `SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [input.projectId],
    );
    const target = roadmap.rows[0]?.proposal.targets.find((entry) => entry.id === input.targetId && (!input.conceptId || entry.conceptId === input.conceptId));
    if (!target) return { kind: 'conflict', conflictType: 'target_unavailable', factId: input.projectId, message: 'An approved target is required.' };
    const poolItems = await scope.client.query<{ final_item: ExerciseItem }>(
      `SELECT final_item FROM exercise_preparations WHERE project_id = $1 AND status = 'admitted' AND final_item IS NOT NULL`, [input.projectId],
    );
    const evidence = await readProjectEvidence(scope.client, input.projectId);
    const previous = await scope.client.query<{ item: ExerciseItem; elo_update: { state: EloRatingState | null } | null }>(
      `SELECT item, elo_update FROM exercise_administrations WHERE project_id = $1 ORDER BY shown_at DESC, id DESC`, [input.projectId],
    );
    const ratingState = previous.rows.find((row) => row.elo_update?.state?.targetId === target.id && String(row.elo_update.state.targetRevision) === target.revision && row.elo_update.state.level === input.level)?.elo_update?.state ?? undefined;
    const decision = selectProductiveExercise({ targetId: target.id, targetRevision: target.revision, level: input.level, source: input.conceptId ? 'tutor_study' : 'code_selected', now: input.now,
      items: poolItems.rows.map(({ final_item }) => ({ item: final_item, poolItemVersion: String(final_item.version) })), evidence, validityEvents: [], learnerMessages: [], learnerRequest: null,
      lastExercise: previous.rows[0] ? { itemId: previous.rows[0].item.itemId, sequence: 0 } : null, helpSinceEvidence: [], memory: null, eloRating: ratingState?.rating ?? null });
    if (decision.status !== 'selected') return { kind: 'conflict', conflictType: 'exercise_unavailable', factId: input.projectId, message: 'No eligible exercise is available.' };
    const item = shuffleItem(decision.candidate);
    const session = await scope.client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [input.projectId]);
    const exerciseId = randomUUID();
    const prediction = calculateEloPrediction({ predictionId: randomUUID(), predictedAt: input.now.toISOString(), item,
      difficultyBand: item.difficultyBand === 'hard' ? 'difficult' : item.difficultyBand, ...(ratingState ? { ratingState } : {}) });
    await scope.client.query(
      `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, snapshot_id, shown_at, selection_decision, elo_prediction, session_id, target_statement)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)`,
      [exerciseId, input.accountId, input.projectId, JSON.stringify(item), target.id, target.revision, item.snapshotId ?? null, input.now, JSON.stringify(decision), JSON.stringify(prediction), session.rows[0]?.id ?? null, target.statement],
    );
    const view = await buildExerciseView(scope.client, exerciseId);
    if (!view) throw new Error('Administration disappeared');
    const event = await appendProjectEvent(scope.client, { projectId: input.projectId, sessionId: session.rows[0]?.id, type: 'exercise_administered', now: input.now, causedBy: input.commandId, refs: { exerciseId }, data: view });
    const receipt = completedReceipt(input, { exerciseId }, event.seq);
    if (storeReceipt) await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
}
