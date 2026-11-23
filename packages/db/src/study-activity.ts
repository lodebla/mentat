import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { appendProjectEvent } from './assessment';

type Queryable = Pool | PoolClient;

export type StudyActivityKind = 'exercise_answered' | 'exercise_clarification' | 'tutor_interaction' | 'artifact_interaction';

/** One effective study activity as the fact `study_activity_recorded` carries it. */
export interface StudyActivity {
  readonly activityId: string;
  readonly kind: StudyActivityKind;
  readonly occurredAt: string;
  readonly projectId: string;
  readonly targetIds: string[];
}

/**
 * Records one effective study activity in the caller's command transaction, which MUST hold the project row lock: a fact of the
 * project log caused by the command. The same command never records it twice, so a retry, a replay or a restart cannot duplicate it.
 */
export async function recordStudyActivity(
  client: PoolClient,
  input: {
    readonly projectId: string;
    readonly sessionId: string | null;
    readonly commandId: string;
    readonly kind: StudyActivityKind;
    readonly targetIds: readonly string[];
    readonly refs: Record<string, string>;
    readonly now: Date;
  },
): Promise<StudyActivity> {
  const existing = await client.query<{ data: StudyActivity }>(
    "SELECT data FROM project_events WHERE project_id = $1 AND event_type = 'study_activity_recorded' AND caused_by = $2 LIMIT 1",
    [input.projectId, input.commandId],
  );
  if (existing.rows[0]) return existing.rows[0].data;
  const activity: StudyActivity = {
    activityId: randomUUID(),
    kind: input.kind,
    occurredAt: input.now.toISOString(),
    projectId: input.projectId,
    targetIds: [...new Set(input.targetIds)],
  };
  await appendProjectEvent(client, {
    projectId: input.projectId,
    sessionId: input.sessionId,
    type: 'study_activity_recorded',
    now: input.now,
    causedBy: input.commandId,
    refs: { activityId: activity.activityId, ...input.refs },
    data: { ...activity },
  });
  return activity;
}

/** The targets of the roadmap concept a learning session studies: the didactic references of a Tutor or artifact interaction. */
export async function sessionTargetIds(client: Queryable, projectId: string, sessionId: string): Promise<string[]> {
  const result = await client.query<{ target_id: string }>(
    `SELECT target->>'id' AS target_id
     FROM learning_sessions s
     JOIN project_roadmaps r ON r.project_id = s.project_id AND r.status = 'approved'
     CROSS JOIN LATERAL jsonb_array_elements(r.proposal->'targets') AS target
     WHERE s.id = $1 AND s.project_id = $2 AND target->>'conceptId' = s.node_id
     ORDER BY target->>'id'`,
    [sessionId, projectId],
  );
  return result.rows.map(({ target_id }) => target_id);
}

/**
 * The learner's last effective study activity, read from the project logs (never from HTTP accesses). Histories written before the
 * fact existed carry their saved answers only: when no `study_activity_recorded` exists yet, the latest of those stands for it.
 */
export async function readLastStudyActivity(client: Queryable, accountId: string): Promise<StudyActivity | null> {
  const recorded = await client.query<{ data: StudyActivity }>(
    `SELECT e.data FROM project_events e JOIN projects p ON p.id = e.project_id
     WHERE p.account_id = $1 AND e.event_type = 'study_activity_recorded'
     ORDER BY e.occurred_at DESC, e.recorded_at DESC, e.seq DESC LIMIT 1`,
    [accountId],
  );
  if (recorded.rows[0]) return recorded.rows[0].data;
  const legacy = await client.query<{ event_id: string; project_id: string; occurred_at: Date; target_id: string }>(
    `SELECT e.event_id, e.project_id, e.occurred_at, a.target_id
     FROM exercise_administrations a JOIN project_events e ON e.event_id = a.answer_event_id
     WHERE a.account_id = $1 AND e.event_type = 'exercise_answer_submitted'
     ORDER BY e.occurred_at DESC, e.seq DESC LIMIT 1`,
    [accountId],
  );
  const row = legacy.rows[0];
  return row
    ? { activityId: row.event_id, kind: 'exercise_answered', occurredAt: row.occurred_at.toISOString(), projectId: row.project_id, targetIds: [row.target_id] }
    : null;
}
