import type { Pool, PoolClient } from 'pg';
import { calculateProgressReading, type ProgressReading, type RoadmapStructure } from '@mentat/engine';
import { calculateProjectLearning, readMemoryObservations } from './learning-progress';

type Queryable = Pool | PoolClient;

export interface PersonalProgressReading extends ProgressReading {
  /** Test accounts read their own dashboard, but their data never enters the real sample of §17. */
  readonly realSample: boolean;
}

/**
 * The learner's own reading (I03), from the pedagogical facts the owning areas persisted: evidence, validity, concessions and memory
 * states. No technical log and no external telemetry is read. Returns null when the project is not this account's.
 */
export async function readProgressReading(client: Queryable, input: { accountId: string; projectId: string; now: Date; from?: string; to?: string }): Promise<PersonalProgressReading | null> {
  const project = await client.query<{ topic: string; created_at: Date; is_test: boolean }>(
    'SELECT p.topic, p.created_at, a.is_test FROM projects p JOIN accounts a ON a.id = p.account_id WHERE p.id = $1 AND p.account_id = $2', [input.projectId, input.accountId]);
  const row = project.rows[0];
  if (!row) return null;
  const period = { from: input.from ?? row.created_at.toISOString(), to: input.to ?? input.now.toISOString() };
  const roadmap = await client.query<{ proposal: RoadmapStructure }>(`SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [input.projectId]);
  const learning = await calculateProjectLearning(client, input.projectId, input.now);
  const proposal = roadmap.rows[0]?.proposal ?? { version: '0', concepts: [], targets: [] };
  const conceptOf = new Map(proposal.targets.map((target) => [target.id, target.conceptId]));
  const administrations = await client.query<{ id: string; assessment: boolean; type: string | null; level: 1 | 2 | 3; outcome: string }>(
    `SELECT e.id, a.assessment_run_id IS NOT NULL AS assessment, a.item->>'type' AS type, (a.item->>'level')::int AS level, e.outcome
     FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id WHERE e.project_id = $1`, [input.projectId]);
  const byEvidence = new Map(administrations.rows.map((entry) => [entry.id, entry]));
  const observations = (await readMemoryObservations(client, input.projectId)).map((observation) => {
    const administration = byEvidence.get(observation.id);
    return {
      ...observation, conceptId: conceptOf.get(observation.targetId) ?? null, level: administration?.level ?? observation.level,
      verdict: observation.verdict, assessment: administration?.assessment ?? false, exerciseType: administration?.type ?? null,
      reviewerVersion: observation.reviewerVersion, policyVersion: observation.policyVersion, engineVersion: observation.engineVersion,
    };
  });
  const models = await client.query<{ id: string }>(
    `SELECT DISTINCT r.reviewer_model_config_id AS id FROM exercise_evaluation_runs r JOIN exercise_administrations a ON a.id = r.exercise_id
     WHERE a.project_id = $1 AND r.reviewer_model_config_id IS NOT NULL`, [input.projectId]);
  const reading = calculateProgressReading({
    now: input.now, period, domain: row.topic, roadmap: proposal,
    targetLearned: learning?.concessions.targetLearned ?? [], conceptLearned: learning?.concessions.conceptLearned ?? [],
    currentTargets: learning?.projections.targets ?? [], observations,
    fsrs: (learning?.projections.memory ?? []).map((memory) => ({ targetId: memory.targetId, targetRevision: memory.targetRevision, status: memory.status, dueAt: memory.dueAt })),
    modelConfigIds: models.rows.map(({ id }) => id),
  });
  return { ...reading, realSample: !row.is_test };
}
