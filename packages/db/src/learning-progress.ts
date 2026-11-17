import { calculateLearningState } from '@mentat/engine';
import type { AccessRequest, Evidence, LearningConcession, LearningResult, LearningState, MemorySnapshot, ReconstructedMemoryState, RoadmapStructure } from '@mentat/engine';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

const parameters = {
  engineVersion: 'progress-engine-v1', policyVersion: 'policy-v1', progressRuleVersion: 'progress-v1',
  availabilityRuleVersion: 'availability-v1', recommendedTargetCount: { minimum: 3, maximum: 7 },
};

function emptyState(): LearningState {
  return { targetStarted: [], targetAttempted: [], targetLearned: [], conceptLearned: [], accessGranted: [], relaxedUnlocks: [], mastery: [], memory: [] };
}

export async function calculateProjectLearning(
  client: Queryable, projectId: string, now: Date, accessRequest?: AccessRequest,
): Promise<LearningResult | null> {
  const roadmap = await client.query<{ proposal: RoadmapStructure }>(
    `SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId],
  );
  if (!roadmap.rows[0]) return null;
  const facts = await client.query<{ fact: LearningConcession }>(
    'SELECT fact FROM learning_concessions WHERE project_id = $1 ORDER BY fact_type, fact_key', [projectId],
  );
  const state = emptyState();
  const mutable = {
    targetStarted: [...state.targetStarted], targetAttempted: [...state.targetAttempted], targetLearned: [...state.targetLearned],
    conceptLearned: [...state.conceptLearned], accessGranted: [...state.accessGranted], relaxedUnlocks: [...state.relaxedUnlocks],
    mastery: [], memory: [] as MemorySnapshot[],
  };
  for (const { fact } of facts.rows) {
    switch (fact.type) {
      case 'TargetStarted': mutable.targetStarted.push(fact); break;
      case 'TargetAttempted': mutable.targetAttempted.push(fact); break;
      case 'TargetLearned': mutable.targetLearned.push(fact); break;
      case 'ConceptLearned': mutable.conceptLearned.push(fact); break;
      case 'AccessGranted': mutable.accessGranted.push(fact); break;
      case 'RelaxedUnlock': mutable.relaxedUnlocks.push(fact); break;
    }
  }
  const memories = await client.query<{ memory: ReconstructedMemoryState }>(
    'SELECT memory FROM target_memory_states WHERE project_id = $1', [projectId],
  );
  mutable.memory = memories.rows.map(({ memory }) => memory.status === 'scheduled'
    ? { targetId: memory.targetId, targetRevision: memory.targetRevision, status: 'scheduled',
        dueAt: memory.dueAt, lastRecallAt: memory.lastMemoryReviewAt, supportEvidenceIds: memory.supportEvidenceIds,
        schedulerVersion: memory.schedulerPolicyVersion }
    : { targetId: memory.targetId, targetRevision: memory.targetRevision, status: 'unknown', dueAt: null });
  const evidence = await readProjectEvidence(client, projectId);
  return calculateLearningState({ roadmap: roadmap.rows[0].proposal, state: mutable,
    facts: { evidence, validityEvents: [], pretestOrientations: [], ...(accessRequest ? { accessRequest } : {}) }, parameters, now });
}

export async function readProjectEvidence(client: Queryable, projectId: string): Promise<Evidence[]> {
  const rows = await client.query<{
    id: string; exercise_id: string; target_id: string; target_revision: string; snapshot_id: string | null;
    outcome: 'pass' | 'partial' | 'fail'; answered_at: Date; created_at: Date; reviewer_version: string | null;
    engine_version: string; policy_version: string; perceived_difficulty: Evidence['perceivedDifficulty'];
    detail: { flags?: readonly string[] }; after_clarification: boolean;
    item: { itemId: string; version: number; level: 1 | 2 | 3 }; answer: { kind: string }; sequence: number;
  }>(
    `SELECT e.*, a.item, a.answer, COALESCE(w.completed_seq, 0)::int AS sequence
     FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id
     LEFT JOIN work_items w ON w.id = (SELECT work_id FROM exercise_evaluation_runs WHERE id = e.evaluation_run_id)
     WHERE e.project_id = $1 ORDER BY e.answered_at, e.id`, [projectId],
  );
  return rows.rows.map((row) => ({
    id: row.id, administrationId: row.exercise_id, poolItemId: row.item.itemId,
    poolItemVersion: String(row.item.version), targetId: row.target_id, targetRevision: String(row.target_revision),
    snapshotId: row.snapshot_id, level: row.item.level, administrationType: 'exercise', response: JSON.stringify(row.answer),
    verdict: row.answer.kind === 'dont_know' ? 'dont_know'
      : row.detail.flags?.includes('empty') ? 'empty'
      : row.detail.flags?.includes('off_topic') ? 'off_topic' : row.outcome,
    answeredAt: row.answered_at.toISOString(), recordedAt: row.created_at.toISOString(), sequence: row.sequence,
    afterClarification: row.after_clarification, perceivedDifficulty: row.perceived_difficulty, reviewerVersion: row.reviewer_version,
    engineVersion: row.engine_version, policyVersion: row.policy_version,
  }));
}

export async function persistProjectLearning(client: Queryable, projectId: string, result: LearningResult): Promise<void> {
  const facts: LearningConcession[] = [
    ...result.concessions.targetStarted, ...result.concessions.targetAttempted, ...result.concessions.targetLearned,
    ...result.concessions.conceptLearned, ...result.concessions.accessGranted, ...result.concessions.relaxedUnlocks,
  ];
  for (const fact of facts) {
    const key = fact.type === 'RelaxedUnlock' ? fact.id : fact.type === 'AccessGranted' ? fact.requestId :
      fact.type === 'ConceptLearned' ? fact.conceptId : fact.targetId;
    await client.query(
      `INSERT INTO learning_concessions (project_id, fact_type, fact_key, fact) VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (project_id, fact_type, fact_key) DO NOTHING`, [projectId, fact.type, key, JSON.stringify(fact)],
    );
  }
}
