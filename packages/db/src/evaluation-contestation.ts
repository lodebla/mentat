import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { feedsLearning, hasVisibleExerciseText, reconstructMemory, recalculateElo, type EloPrediction, type EloLevel, type ExerciseItem } from '@mentat/engine';
import { appendProjectEvent, buildExerciseView, completedReceipt, lockAdministration, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { retireContestedItem } from './exercise-retirement';
import { queueContestationReply } from './contestation-replies';
import { calculateProjectLearning, persistProjectLearning, readEvidenceValidity, readMemoryObservations, readProjectEvidence } from './learning-progress';
import { readProjectMemoryPolicy } from './memory-policies';

/**
 * «Contesta il voto» (§9, §4.8). A contestation is a persistent fact about one evidence: the answer, the verdict and the evidence are never
 * rewritten, and validity is a projection of it. In the same transaction as the event the estimates that depended on the evidence are
 * recalculated, so nothing reads a state that still counts it: Elo (chronologically, as a fact of its own), the FSRS card and the
 * `MemorySnapshot` of its target, and the learning projection. Concessions already granted are never revoked: they are facts, and
 * `calculateProjectLearning` only adds. The item leaves the pool through the ordinary retirement and one replacement is queued.
 */

export const causeNotDistinguished = 'causa non distinta: criteri o Reviewer';

interface EvidenceRow {
  id: string; outcome: string; criteria: { id: string; met: boolean }[]; detail: unknown; reviewer_version: string | null; closed_scorer_version: string | null;
}

/** Elo of the target, revision and level of a contested evidence, chronologically over what is still valid; one recalculation fact per contestation. */
async function recalculateEloFor(client: PoolClient, input: { projectId: string; targetId: string; targetRevision: string; level: EloLevel; evidenceId: string; eventId: string; seq: number; now: Date }): Promise<void> {
  const administrations = await client.query<{ elo_prediction: EloPrediction; evidence_id: string }>(
    `SELECT a.elo_prediction, e.id AS evidence_id FROM exercise_administrations a JOIN exercise_evidences e ON e.exercise_id = a.id
     WHERE a.project_id = $1 AND a.target_id = $2 AND a.target_revision = $3 AND a.item->>'level' = $4 AND a.elo_prediction IS NOT NULL`,
    [input.projectId, input.targetId, input.targetRevision, String(input.level)],
  );
  const evidence = await readProjectEvidence(client, input.projectId);
  const validity = await readEvidenceValidity(client, input.projectId, evidence);
  const observations = administrations.rows.flatMap((row) => {
    const entry = evidence.find(({ id }) => id === row.evidence_id);
    return entry && feedsLearning(entry) ? [{ prediction: row.elo_prediction, evidence: entry, validity: validity.get(entry.id) ?? 'active' }] : [];
  });
  const recalculationId = randomUUID();
  const result = recalculateElo({ recalculationId, reason: 'evidence_excluded', recalculatedAt: input.now.toISOString(), targetId: input.targetId, targetRevision: input.targetRevision, level: input.level, observations });
  await client.query(
    `INSERT INTO elo_recalculations (id, project_id, caused_by_evidence_id, event_id, seq, reason, target_id, target_revision, level, state, updates, recalculated_at)
     VALUES ($1, $2, $3, $4, $5, 'evidence_excluded', $6, $7, $8, $9::jsonb, $10::jsonb, $11)`,
    [recalculationId, input.projectId, input.evidenceId, input.eventId, input.seq, input.targetId, input.targetRevision, input.level, JSON.stringify(result.state), JSON.stringify(result.updates), input.now],
  );
}

export async function contestEvaluation(
  pool: Pool,
  input: { accountId: string; projectId: string; commandId: string; exerciseId: string; reason?: string | undefined; unrequestedCriterionIds?: readonly string[] | undefined; now: Date },
): Promise<CommandOutcome> {
  const reason = input.reason && hasVisibleExerciseText(input.reason) ? input.reason.trim() : null;
  const ids = input.unrequestedCriterionIds;
  const report = ids ? { unrequestedCriterionIds: ids.length > 1 ? [...ids].sort() : ids } : {};
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'contest_evaluation', payload: { exerciseId: input.exerciseId, reason, ...report }, now: input.now }, async (scope) => {
    const { client } = scope;
    const exercise = await lockAdministration(client, input.exerciseId, input.projectId, input.accountId);
    if (!exercise) return { kind: 'not_found' };
    // Only a grade can be contested: an administration in `error` has none, and one still waiting has not been graded yet.
    if (exercise.evaluation_status !== 'evaluated') {
      return { kind: 'conflict', conflictType: 'exercise_not_graded', factId: exercise.id, message: 'There is no grade to contest.' };
    }
    const evidence = (await client.query<EvidenceRow>('SELECT id, outcome, criteria, detail, reviewer_version, closed_scorer_version FROM exercise_evidences WHERE exercise_id = $1', [exercise.id])).rows[0];
    if (!evidence) throw new Error('An evaluated exercise has no evidence.');
    const item = exercise.item as ExerciseItem;
    if (ids && (item.type !== 'open_short' || exercise.answer?.kind !== 'answer'
      || !ids.every((id) => item.evaluation.criteria.some((c) => c.id === id) && evidence.criteria.some((c) => c.id === id && !c.met)))) {
      return { kind: 'invalid_request', message: 'Only unmet criteria of this open answer can be reported.' };
    }
    const already = (await client.query<{ seq: number }>('SELECT seq FROM evidence_contestations WHERE evidence_id = $1', [evidence.id])).rows[0];
    if (already) {
      // The evidence is already contested: another command, another tab or a repeat adds no event, no retirement and no work.
      const receipt = completedReceipt(input, { exerciseId: exercise.id, evidenceId: evidence.id }, Number(already.seq));
      await storeCommand(scope, receipt, Number(already.seq), null);
      return { kind: 'completed', receipt, queueWorkId: null };
    }

    const eventId = randomUUID();
    const seq = Number((await client.query<{ seq: number }>('SELECT COALESCE(max(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1', [input.projectId])).rows[0]!.seq);
    const caseRecord = { exerciseId: exercise.id, item, answer: exercise.answer, verdict: { outcome: evidence.outcome, criteria: evidence.criteria, detail: evidence.detail, reviewerVersion: evidence.reviewer_version, closedScorerVersion: evidence.closed_scorer_version }, reason, ...report };
    await client.query(
      `INSERT INTO evidence_contestations (event_id, project_id, evidence_id, exercise_id, seq, reason, cause_note, case_record, contested_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [eventId, input.projectId, evidence.id, exercise.id, seq, reason, item.type === 'open_short' ? causeNotDistinguished : null, JSON.stringify(caseRecord), input.now],
    );

    if (reason) await queueContestationReply(client, eventId, 1);

    // Only an answer that fed the rating recalculates it: a pretest answer fed none (`feedsLearning`), unless a legacy one already did.
    if ((await client.query(`SELECT 1 FROM exercise_administrations a WHERE a.id = $1 AND a.elo_prediction IS NOT NULL
        AND (a.elo_update IS NOT NULL OR NOT EXISTS (SELECT 1 FROM assessment_runs r WHERE r.id = a.assessment_run_id AND r.kind = 'pretest'))`, [exercise.id])).rowCount) {
      await recalculateEloFor(client, { projectId: input.projectId, targetId: exercise.target_id, targetRevision: exercise.target_revision, level: item.level, evidenceId: evidence.id, eventId, seq, now: input.now });
    }
    const memory = await reconstructMemory({ targetId: exercise.target_id, targetRevision: exercise.target_revision, observations: await readMemoryObservations(client, input.projectId) },
      await readProjectMemoryPolicy(client, input.projectId));
    await client.query(
      `INSERT INTO target_memory_states (project_id, target_id, target_revision, last_event_seq, memory, policy) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
       ON CONFLICT (project_id, target_id, target_revision) DO UPDATE SET last_event_seq = EXCLUDED.last_event_seq, memory = EXCLUDED.memory, policy = EXCLUDED.policy`,
      [input.projectId, exercise.target_id, exercise.target_revision, seq, JSON.stringify(memory.memory), JSON.stringify(memory.policy)],
    );
    const learning = await calculateProjectLearning(client, input.projectId, input.now);
    if (learning) {
      await persistProjectLearning(client, input.projectId, learning);
      await client.query(`INSERT INTO project_learning_cache (project_id, last_event_seq, learning) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (project_id) DO UPDATE SET last_event_seq = EXCLUDED.last_event_seq, learning = EXCLUDED.learning`, [input.projectId, seq, JSON.stringify(learning)]);
    }
    await client.query(
      `INSERT INTO memory_snapshots (id, project_id, exercise_id, event_id, event_seq, target_id, target_revision, memory, policy, learning) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb)`,
      [randomUUID(), input.projectId, exercise.id, eventId, seq, exercise.target_id, exercise.target_revision, JSON.stringify(memory.memory), JSON.stringify(memory.policy), JSON.stringify(learning)],
    );

    const view = await buildExerciseView(client, exercise.id);
    if (!view) throw new Error('The exercise view could not be built.');
    await appendProjectEvent(client, { projectId: input.projectId, eventId, type: 'exercise_evaluation_contested', now: input.now, causedBy: input.commandId, sessionId: exercise.session_id,
      refs: { exerciseId: exercise.id, evidenceId: evidence.id }, data: view });
    const retirement = await retireContestedItem(client, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, itemId: item.itemId, exerciseId: exercise.id, reason, now: input.now, causedBy: input.commandId });
    const receipt = completedReceipt(input, { exerciseId: exercise.id, evidenceId: evidence.id }, seq);
    await storeCommand(scope, receipt, seq, retirement.replacementWorkId);
    return { kind: 'completed', receipt, queueWorkId: retirement.replacementWorkId };
  });
}
