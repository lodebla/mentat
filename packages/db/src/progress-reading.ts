import type { Pool, PoolClient } from 'pg';
import { calculateProgressReading, calculateReviewReading, feedsLearning, memoryDueEpisodes, reviewNeeds, roadmapHistory, type CheckObservation, type HistoricalPlanDay, type MemoryObservation, type ProgressReading, type ReviewReading, type RoadmapStructure, type TargetLearnedConcession, type VersionInForce } from '@mentat/engine';
import { calculateProjectLearning, readMemoryObservations } from './learning-progress';
import { readProjectPolicyTimeline } from './memory-policies';
import { accountPlanDay } from './review-plan';

export interface PersonalProgressReading extends ProgressReading {
  /** Test accounts read their own dashboard, but their data never enters the real sample of §17. */
  readonly realSample: boolean;
  /** I18: adherence to the historical daily plans, coverage of the real need and the learner's return, three readings kept apart; null when unavailable. */
  readonly reviews: ReviewReading | null;
}

type ReadingInput = { accountId: string; projectId: string; now: Date; from?: string; to?: string };

/**
 * The learner's own reading (I03), from the pedagogical facts the owning areas persisted: evidence, validity, concessions, memory states and
 * the roadmap versions the applied patches replaced. No technical log and no external telemetry is read. Returns null when the project is
 * not this account's. One REPEATABLE READ transaction for every query: the roadmap versions, the concessions, the evidence with its outcome
 * and rating are facts of the same moment, whatever a patch, an evaluation or a contestation commits meanwhile (as readProjectSnapshot does).
 */
export async function readProgressReading(pool: Pool, input: ReadingInput): Promise<PersonalProgressReading | null> {
  const client = await pool.connect();
  try {
    await client.query('ROLLBACK');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await readInSnapshot(client, input);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function readInSnapshot(client: PoolClient, input: ReadingInput): Promise<PersonalProgressReading | null> {
  const project = await client.query<{ topic: string; created_at: Date; is_test: boolean }>(
    'SELECT p.topic, p.created_at, a.is_test FROM projects p JOIN accounts a ON a.id = p.account_id WHERE p.id = $1 AND p.account_id = $2', [input.projectId, input.accountId]);
  const row = project.rows[0];
  if (!row) return null;
  const period = { from: input.from ?? row.created_at.toISOString(), to: input.to ?? input.now.toISOString() };
  const roadmap = await client.query<{ proposal: RoadmapStructure; approved_at: Date | null }>(`SELECT proposal, approved_at FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [input.projectId]);
  // Applied patches and repository renewals replace the structure in force; a closed period keeps its own versions.
  const replaced = await client.query<{ previous_roadmap: RoadmapStructure; applied_at: Date; applied_roadmap_version: number }>(
    `SELECT previous_roadmap, applied_at, applied_roadmap_version
     FROM roadmap_patch_proposals WHERE project_id = $1 AND status = 'applied'
     UNION ALL
     SELECT prior.proposal, updated.occurred_at, (updated.data #>> '{roadmap,version}')::integer
     FROM project_events updated
     CROSS JOIN LATERAL (
       SELECT earlier.data #> '{roadmap,proposal}' AS proposal
       FROM project_events earlier
       WHERE earlier.project_id = updated.project_id AND earlier.seq < updated.seq
         AND earlier.data #>> '{roadmap,status}' = 'approved'
       ORDER BY earlier.seq DESC LIMIT 1
     ) prior
     WHERE updated.project_id = $1 AND updated.event_type = 'repository_update_completed'
       AND updated.data #>> '{roadmap,status}' = 'approved'
       AND updated.data #>> '{roadmap,proposal,version}' <> prior.proposal->>'version'
     ORDER BY applied_at, applied_roadmap_version`, [input.projectId]);
  const learning = await calculateProjectLearning(client, input.projectId, input.now);
  const proposal = roadmap.rows[0]?.proposal ?? { version: '0', concepts: [], targets: [] };
  const replacedRoadmaps = replaced.rows.map((entry) => ({ roadmap: entry.previous_roadmap, replacedAt: entry.applied_at.toISOString(), appliedVersion: Number(entry.applied_roadmap_version) }));
  const conceptOf = new Map([...replacedRoadmaps.map(({ roadmap: version }) => version), proposal].flatMap(({ targets }) => targets.map((target) => [target.id, target.conceptId] as const)));
  // A pretest or test-out answer, in a run or in a direct `testOut` administration, shows knowledge the learner already had. The recall
  // outcome comes with the observation, from the same evidence row as the FSRS rating it was persisted with, never derived again from the verdict.
  const administrations = await client.query<{ id: string; assessment: boolean; type: string | null; level: 1 | 2 | 3; model_config_id: string | null; generator_config_id: string | null; solver_config_id: string | null; snapshot_id: string | null; scheduler_policy_version: string | null }>(
    `SELECT e.id, (a.assessment_run_id IS NOT NULL OR a.test_out) AS assessment, a.item->>'type' AS type, (a.item->>'level')::int AS level,
            r.reviewer_model_config_id AS model_config_id, p.generator_config_id, p.solver_config_id, a.snapshot_id, e.scheduler_policy_version
     FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id LEFT JOIN exercise_evaluation_runs r ON r.id = e.evaluation_run_id
     LEFT JOIN exercise_preparations p ON p.project_id = a.project_id AND p.item_id = a.item->>'itemId' AND p.status = 'admitted'
     WHERE e.project_id = $1`, [input.projectId]);
  const byEvidence = new Map(administrations.rows.map((entry) => [entry.id, entry]));
  // A pretest answer is a hint (`feedsLearning`): it stays in the history but faces no target, reconfirms nothing and is no recall. Only
  // the depth measure reads it, apart, as a pass at its level.
  const evidence = await readMemoryObservations(client, input.projectId);
  const pretestAnswers = evidence.filter((observation) => !feedsLearning(observation)).map((observation) => ({
    id: observation.id, targetId: observation.targetId, targetRevision: observation.targetRevision, answeredAt: observation.answeredAt,
    level: byEvidence.get(observation.id)?.level ?? observation.level, verdict: observation.verdict, validity: observation.validity, afterClarification: observation.afterClarification,
  }));
  const observations = evidence.filter(feedsLearning).map((observation) => {
    const administration = byEvidence.get(observation.id);
    return {
      ...observation, conceptId: conceptOf.get(observation.targetId) ?? null, level: administration?.level ?? observation.level,
      verdict: observation.verdict, assessment: administration?.assessment ?? false, exerciseType: administration?.type ?? null,
      repositorySnapshotId: administration?.snapshot_id ?? null,
      reviewerVersion: observation.reviewerVersion, modelConfigId: administration?.model_config_id ?? null,
      producerConfigIds: [administration?.generator_config_id ?? null, administration?.solver_config_id ?? null],
      memoryPolicyVersion: administration?.scheduler_policy_version ?? null,
      policyVersion: observation.policyVersion, engineVersion: observation.engineVersion,
    };
  });
  const reading = calculateProgressReading({
    now: input.now, period, domain: row.topic, roadmap: proposal, approvedAt: roadmap.rows[0]?.approved_at?.toISOString() ?? null, replacedRoadmaps,
    targetStarted: learning?.concessions.targetStarted ?? [], targetLearned: learning?.concessions.targetLearned ?? [], conceptLearned: learning?.concessions.conceptLearned ?? [],
    currentTargets: learning?.projections.targets ?? [], observations, pretestAnswers,
    fsrs: (learning?.projections.memory ?? []).map((memory) => ({ targetId: memory.targetId, targetRevision: memory.targetRevision, status: memory.status, dueAt: memory.dueAt })),
  });
  return { ...reading, realSample: !row.is_test, reviews: await reviewReading(client, input, { period, observations, versions: roadmapHistory({ approvedAt: roadmap.rows[0]?.approved_at?.toISOString() ?? null, replacedRoadmaps, roadmap: proposal }), targetLearned: learning?.concessions.targetLearned ?? [] }) };
}

/**
 * Adherence, coverage and return (I18). A failure here (a time zone Postgres does not know, anomalous data) never takes the rest of the
 * reading down: the review part is then null, and the page says it is unavailable. Nothing of the learner's content is logged.
 */
async function reviewReading(
  client: PoolClient, input: ReadingInput,
  facts: { period: { from: string; to: string }; observations: readonly (CheckObservation & MemoryObservation)[]; versions: readonly VersionInForce[]; targetLearned: readonly TargetLearnedConcession[] },
): Promise<ReviewReading | null> {
  try {
    const policyAt = await readProjectPolicyTimeline(client, input.projectId);
    // V14: the deadlines the snapshots recorded, read rather than recalculated where they rest on the same observations.
    const recorded = (await client.query<{ target_id: string; target_revision: string; event_seq: number; occurred_at: Date; memory: { dueAt?: string | null; supportEvidenceIds?: string[] } }>(
      `SELECT s.target_id, s.target_revision, s.event_seq, e.occurred_at, s.memory FROM memory_snapshots s
       JOIN project_events e ON e.project_id = s.project_id AND e.seq = s.event_seq WHERE s.project_id = $1`, [input.projectId],
    )).rows.map((row) => ({
      targetId: row.target_id, targetRevision: row.target_revision, sequence: Number(row.event_seq), recordedAt: row.occurred_at.toISOString(),
      supportEvidenceIds: row.memory.supportEvidenceIds ?? [], dueAt: row.memory.dueAt ?? null,
    }));
    const dueEpisodes = await memoryDueEpisodes(facts.observations, ({ sequence }) => policyAt(sequence), recorded);
    const needs = reviewNeeds({ versions: facts.versions, dueEpisodes, targetLearned: facts.targetLearned, observations: facts.observations });
    // The return is the learner's: every project of the account. A start or resumption of a session is the learner's own command; a move
    // of a chat to another node (`refs.nodeChangeId`, ONECHAT) is neither. An effective study activity shows study resumed also in a
    // session still active.
    // The event type is written in the statement (one of two constants), so each query matches its partial index on `project_events`.
    const instants = async (type: 'session_switched' | 'study_activity_recorded') => (await client.query<{ occurred_at: Date }>(
      `SELECT e.occurred_at FROM projects p JOIN project_events e ON e.project_id = p.id
       WHERE p.account_id = $1 AND e.event_type = '${type}' AND e.occurred_at <= $2 AND NOT e.refs ? 'nodeChangeId' ORDER BY e.occurred_at`, [input.accountId, input.now])).rows
      .map(({ occurred_at }) => occurred_at.toISOString());
    return calculateReviewReading({
      now: input.now, period: facts.period, needs, planDays: await historicalPlanDays(client, input.projectId, facts.period, (await accountPlanDay(client, input.accountId, input.now)).planDay),
      sessions: { starts: await instants('session_switched'), activities: await instants('study_activity_recorded') },
    });
  } catch (error) {
    console.error('progress reading: review part unavailable', { projectId: input.projectId, error: error instanceof Error ? error.name : 'unknown' });
    return null;
  }
}

/**
 * The project's share of each day's plan in the period, as it stood that day: the ordinary review the learner started, or the last
 * proposal of the day if none was. Later versions supersede only the proposals of their own day, so a replanning never rewrites a past
 * day. What the review session of the day evaluated is completed; an answer still in evaluation, or whose evaluation broke, is apart.
 */
async function historicalPlanDays(client: PoolClient, projectId: string, period: { from: string; to: string }, planDay: string): Promise<HistoricalPlanDay[]> {
  // The day of each plan is in the plan's time zone; the UTC dates one day wider bound the scan on the index. Today is the planner's
  // day (`accountPlanDay`, TZ): across a change of zone the kept plan is still today's, its unstarted reviews still open.
  const days = await client.query<{ plan_day: string; version: number; items: { targetId: string }[]; session_id: string | null; today: boolean; started: boolean }>(
    `SELECT r.plan_day::text AS plan_day, p.version, r.items, r.session_id,
            r.plan_day >= $4::date AS today, r.status IN ('started', 'completed') AS started
     FROM reviews r JOIN review_plans p ON p.id = r.plan_id
     WHERE r.project_id = $1 AND r.mode = 'ordinary' AND r.status <> 'superseded'
       AND r.plan_day BETWEEN ($2::timestamptz AT TIME ZONE 'UTC')::date - 1 AND ($3::timestamptz AT TIME ZONE 'UTC')::date + 1
       AND r.plan_day BETWEEN ($2::timestamptz AT TIME ZONE p.time_zone)::date AND ($3::timestamptz AT TIME ZONE p.time_zone)::date
     ORDER BY r.plan_day`, [projectId, period.from, period.to, planDay]);
  const sessionIds = days.rows.flatMap(({ session_id }) => session_id ? [session_id] : []);
  const answered = sessionIds.length === 0 ? [] : (await client.query<{ session_id: string; target_id: string; evaluation_status: string }>(
    `SELECT DISTINCT session_id, target_id, evaluation_status FROM exercise_administrations
     WHERE session_id = ANY($1::uuid[]) AND evaluation_status <> 'awaiting_answer'`, [sessionIds])).rows;
  return days.rows.map((day) => {
    const ofSession = answered.filter(({ session_id }) => session_id === day.session_id);
    return {
      planDay: day.plan_day, planVersion: Number(day.version), proposedTargetIds: day.items.map(({ targetId }) => targetId), today: day.today, started: day.started,
      completedTargetIds: ofSession.filter(({ evaluation_status }) => evaluation_status === 'evaluated').map(({ target_id }) => target_id),
      evaluatingTargetIds: ofSession.filter(({ evaluation_status }) => evaluation_status !== 'evaluated').map(({ target_id }) => target_id),
    };
  });
}
