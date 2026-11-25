import type { Pool } from 'pg';
import { compareEasyRecall, isUsableMemoryObservation, TESTER_MEMORY_LABELS, type EasyRecallAnswer, type EasyRecallExclusion } from '@mentat/engine';
import type { TesterMemoryView } from '@mentat/contract';
import { readMemoryObservations } from './learning-progress';
import type { StoredReviewItem } from './review-plan';
import { inTesterSnapshot } from './tester-elo';

export type TesterMemoryOutcome = { kind: 'ok'; view: TesterMemoryView } | { kind: 'forbidden' } | { kind: 'not_found' };

/** Ceiling of every list of the view (the most recent entries); the comparison counts the whole history. */
export const TESTER_MEMORY_LIST_LIMIT = 100;

type Memory = Record<string, unknown>;
interface SnapshotRow { exercise_id: string | null; event_id: string; event_seq: number; target_id: string; target_revision: string; memory: Memory }
const snapshotOf = (row: SnapshotRow) => ({ eventId: row.event_id, eventSeq: Number(row.event_seq), memory: row.memory });
const numberOrNull = (value: unknown) => typeof value === 'number' ? value : null;

/**
 * I19: memory and review plan as the owner reads them in the tester view (Iterazione, storie 36–38): per target of the roadmap the FSRS memory now,
 * the snapshots it went through and the plan's proposal with its reason; per answer the Elo difficulty of the item, the FSRS difficulty of the memory
 * and the perceived one; the next recall of the fast and easy answers against the others. Reads persisted facts only, in one snapshot: the snapshots
 * are the base of every historical value, never the current state. Writes nothing and holds no lock.
 */
export async function readTesterMemory(pool: Pool, accountId: string, projectId: string, options: { readonly fastAnswerSeconds: number }): Promise<TesterMemoryOutcome> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterMemoryView> => {
    const roadmap = await client.query<{ proposal: { targets: { id: string; revision: string | number }[] } }>(`SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId]);
    const states = await client.query<{ target_id: string; target_revision: string; memory: Memory }>('SELECT target_id, target_revision, memory FROM target_memory_states WHERE project_id = $1', [projectId]);
    const snapshots = await client.query<SnapshotRow>(
      'SELECT exercise_id, event_id, event_seq, target_id, target_revision, memory FROM memory_snapshots WHERE project_id = $1 ORDER BY event_seq, id', [projectId],
    );
    // The learner's latest plan: this project's share of its day, started or still proposed by that version (as the plan view reads it).
    const plan = (await client.query<{ id: string; plan_day: string }>('SELECT id, plan_day::text AS plan_day FROM review_plans WHERE account_id = $1 ORDER BY version DESC LIMIT 1', [accountId])).rows[0];
    const reviews = plan ? (await client.query<{ status: 'proposed' | 'started' | 'completed'; items: StoredReviewItem[]; plan_day: string; version: number }>(
      `SELECT r.status, r.items, r.plan_day::text AS plan_day, p.version FROM reviews r JOIN review_plans p ON p.id = r.plan_id
       WHERE r.project_id = $1 AND r.plan_day = $2::date AND r.mode = 'ordinary' AND (r.status IN ('started', 'completed') OR (r.plan_id = $3 AND r.status = 'proposed'))`,
      [projectId, plan.plan_day, plan.id],
    )).rows : [];
    const administrations = await client.query<{ id: string; target_id: string; target_revision: string; shown_at: Date; answered_at: Date; perceived_difficulty: string | null; item_elo: unknown }>(
      `SELECT id, target_id, target_revision, shown_at, answered_at, perceived_difficulty, elo_prediction->'itemDifficultyAtPrediction' AS item_elo
       FROM exercise_administrations WHERE project_id = $1 AND answered_at IS NOT NULL ORDER BY answered_at DESC, id DESC`, [projectId],
    );
    const observations = await readMemoryObservations(client, projectId);

    const byRevision = new Map<string, SnapshotRow[]>();
    // The snapshot an evaluation wrote: the first one naming its exercise (a later contestation writes another).
    const evaluationSnapshot = new Map<string, SnapshotRow>();
    for (const row of snapshots.rows) {
      const key = `${row.target_id}\u0000${row.target_revision}`;
      const list = byRevision.get(key);
      if (list) list.push(row);
      else byRevision.set(key, [row]);
      if (row.exercise_id && !evaluationSnapshot.has(row.exercise_id)) evaluationSnapshot.set(row.exercise_id, row);
    }
    const state = new Map(states.rows.map((row) => [`${row.target_id}\u0000${row.target_revision}`, row.memory]));
    const planned = new Map<string, NonNullable<TesterMemoryView['targets'][number]['plan']>>();
    for (const review of reviews) {
      for (const item of review.items) {
        planned.set(`${item.targetId}\u0000${item.targetRevision}`, { planDay: review.plan_day, planVersion: Number(review.version), reason: item.reason, reviewStatus: review.status });
      }
    }
    const targets = (roadmap.rows[0]?.proposal.targets ?? []).map(({ id, revision }): TesterMemoryView['targets'][number] => {
      const key = `${id}\u0000${String(revision)}`;
      const memory = state.get(key);
      const history = byRevision.get(key) ?? [];
      return {
        targetId: id, targetRevision: String(revision),
        fsrs: {
          status: typeof memory?.status === 'string' ? memory.status : 'unknown', dueAt: (memory?.dueAt as string | null | undefined) ?? null,
          stability: numberOrNull(memory?.stability), difficulty: numberOrNull(memory?.difficulty), lastMemoryReviewAt: (memory?.lastMemoryReviewAt as string | null | undefined) ?? null,
        },
        plan: planned.get(key) ?? null,
        snapshots: history.slice(-TESTER_MEMORY_LIST_LIMIT).map(snapshotOf),
        snapshotsTruncated: history.length > TESTER_MEMORY_LIST_LIMIT,
      };
    });

    const administration = new Map(administrations.rows.map((row) => [row.id, row]));
    const responseSeconds = (row: { shown_at: Date; answered_at: Date }) => Math.max(0, (row.answered_at.getTime() - row.shown_at.getTime()) / 1000);
    const answers: EasyRecallAnswer[] = observations.flatMap((observation) => {
      const row = administration.get(observation.administrationId);
      return row ? [{
        exerciseId: row.id, targetId: observation.targetId, targetRevision: observation.targetRevision, answeredAt: observation.answeredAt, sequence: observation.sequence,
        responseSeconds: responseSeconds(row), perceivedDifficulty: row.perceived_difficulty, memoryObservation: isUsableMemoryObservation(observation), recalled: observation.recallOutcome === 'success',
      }] : [];
    });
    const comparison = compareEasyRecall({ fastAnswerSeconds: options.fastAnswerSeconds, answers });
    const recent = (left: { exerciseId: string }, right: { exerciseId: string }) =>
      administration.get(right.exerciseId)!.answered_at.getTime() - administration.get(left.exerciseId)!.answered_at.getTime() || right.exerciseId.localeCompare(left.exerciseId);
    const excludedCounts: Record<EasyRecallExclusion, number> = { not_memory_observation: 0, no_next_recall: 0, revision_changed: 0, no_comparable_interval: 0 };
    for (const { reason } of comparison.excluded) excludedCounts[reason] += 1;

    return {
      labels: { ...TESTER_MEMORY_LABELS },
      listLimit: TESTER_MEMORY_LIST_LIMIT,
      targets,
      administrations: administrations.rows.slice(0, TESTER_MEMORY_LIST_LIMIT).map((row) => ({
        exerciseId: row.id, targetId: row.target_id, targetRevision: String(row.target_revision), answeredAt: row.answered_at.toISOString(), responseSeconds: responseSeconds(row),
        difficulties: { exerciseElo: numberOrNull(row.item_elo), memoryFsrs: numberOrNull(evaluationSnapshot.get(row.id)?.memory.difficulty), perceived: row.perceived_difficulty },
      })),
      administrationsTruncated: administrations.rows.length > TESTER_MEMORY_LIST_LIMIT,
      easyComparison: {
        version: comparison.version, fastAnswerSeconds: comparison.fastAnswerSeconds, definition: comparison.definition,
        intervals: comparison.intervals.map((interval) => ({ ...interval, days: [interval.days[0], interval.days[1]] as [number, number] })),
        observations: [...comparison.observations].sort(recent).slice(0, TESTER_MEMORY_LIST_LIMIT).map((observation) => {
          // The memory in force before the recall: the latest snapshot of the revision before the one the recall's evaluation wrote.
          const recallSeq = evaluationSnapshot.get(observation.recallExerciseId)?.event_seq;
          const before = recallSeq === undefined ? undefined
            : (byRevision.get(`${observation.targetId}\u0000${observation.targetRevision}`) ?? []).findLast((row) => Number(row.event_seq) < Number(recallSeq));
          return { ...observation, basedOn: before ? snapshotOf(before) : null };
        }),
        observationsTruncated: comparison.observations.length > TESTER_MEMORY_LIST_LIMIT,
        excluded: [...comparison.excluded].sort(recent).slice(0, TESTER_MEMORY_LIST_LIMIT),
        excludedTruncated: comparison.excluded.length > TESTER_MEMORY_LIST_LIMIT,
        excludedCounts,
      },
    };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}
