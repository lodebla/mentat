import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  buildMemoryPolicyDefinition, sameMemoryPolicyDefinition,
  type MemoryPolicyDefinition, type MemoryPolicyOverride, type MemorySchedulerPolicy,
} from '@mentat/engine';
import { appendProjectEvent } from './assessment';
import { calculateProjectLearning, readMemoryObservations } from './learning-progress';
import { projectSchedule } from './study-memory';
import { isProjectArchived } from './object-lifecycle';
import { accountPlanDay, ensureReviewPlanInTransaction, publishReviewPlanFacts, readCurrentReviewPlan, type ReviewPlanSettings } from './review-plan';
import { accountNow } from './test-qa';
import { readTestMode } from '../../instance/src/test-mode';

type Queryable = Pool | PoolClient;

interface PolicyRow {
  version: string;
  library_version: string;
  algorithm: string;
  recall_rule_version: string;
  configuration: MemorySchedulerPolicy['configuration'];
}

const POLICY_COLUMNS = 'version, library_version, algorithm, recall_rule_version, configuration';

function policyOf(row: PolicyRow): MemorySchedulerPolicy {
  return {
    schedulerPolicyVersion: row.version, libraryVersion: row.library_version, algorithm: row.algorithm as MemorySchedulerPolicy['algorithm'],
    recallRuleVersion: row.recall_rule_version, configuration: row.configuration,
  };
}

/**
 * V14: the FSRS policy the build applies. Only a test environment (MENTAT_TEST_MODE=1) may stand in another library, configuration or
 * rating rule (`MENTAT_TEST_MEMORY_POLICY`, JSON), as a change to them would; production has one policy, the build's.
 */
export async function buildMemoryPolicy(environment: NodeJS.ProcessEnv = process.env): Promise<MemoryPolicyDefinition> {
  const override = readTestMode(environment).memoryPolicy;
  return buildMemoryPolicyDefinition(override ? JSON.parse(override) as MemoryPolicyOverride : {});
}

/** The policy registered last by `mentat update`: the one every project is migrated to. */
export async function readActiveMemoryPolicy(client: Pick<PoolClient, 'query'>): Promise<MemorySchedulerPolicy> {
  const row = (await client.query<PolicyRow>(`SELECT ${POLICY_COLUMNS} FROM memory_policies ORDER BY ordinal DESC LIMIT 1`)).rows[0];
  if (!row) throw new Error('No memory policy is registered: the migrations of the database are incomplete.');
  return policyOf(row);
}

/**
 * V14: null when the build's policy is the active registered one; otherwise the active version, under which this build must not compute
 * (web and worker wait, and `/ready` answers 503, until `mentat update` registers the build's policy).
 */
export async function memoryPolicyMismatch(client: Pick<PoolClient, 'query'>, definition: MemoryPolicyDefinition): Promise<string | null> {
  const active = await readActiveMemoryPolicy(client);
  return sameMemoryPolicyDefinition(definition, active) ? null : active.schedulerPolicyVersion;
}

/** The policy the project's memory is computed with: the previous one until the project's own migration commits. */
export async function readProjectMemoryPolicy(client: Queryable, projectId: string): Promise<MemorySchedulerPolicy> {
  const row = (await client.query<PolicyRow>(
    `SELECT ${POLICY_COLUMNS.split(', ').map((column) => `m.${column}`).join(', ')} FROM projects p JOIN memory_policies m ON m.version = p.memory_policy_version WHERE p.id = $1`,
    [projectId],
  )).rows[0];
  if (!row) throw new Error('The project has no memory policy.');
  return policyOf(row);
}

/**
 * The policy in force at each point of the project's history: the one its memory had before the first migration, then the one each
 * `memory_policy_migrated` fact installed. A past deadline keeps the policy of its time (`sequence` is the project sequence).
 */
export async function readProjectPolicyTimeline(client: Queryable, projectId: string): Promise<(sequence: number) => MemorySchedulerPolicy> {
  const migrations = (await client.query<{ seq: number; policy_version: string; previous_policy_version: string }>(
    `SELECT seq, data->>'policyVersion' AS policy_version, data->>'previousPolicyVersion' AS previous_policy_version
     FROM project_events WHERE project_id = $1 AND event_type = 'memory_policy_migrated' ORDER BY seq`, [projectId],
  )).rows.map((row) => ({ seq: Number(row.seq), version: row.policy_version, previous: row.previous_policy_version }));
  const current = await readProjectMemoryPolicy(client, projectId);
  const versions = [...new Set(migrations.flatMap(({ version, previous }) => [version, previous]))];
  const policies = new Map<string, MemorySchedulerPolicy>([[current.schedulerPolicyVersion, current]]);
  if (versions.length > 0) {
    for (const row of (await client.query<PolicyRow>(`SELECT ${POLICY_COLUMNS} FROM memory_policies WHERE version = ANY($1::text[])`, [versions])).rows) {
      policies.set(row.version, policyOf(row));
    }
  }
  const initial = policies.get(migrations[0]?.previous ?? current.schedulerPolicyVersion) ?? current;
  return (sequence) => {
    const last = migrations.filter(({ seq }) => seq < sequence).at(-1);
    return last ? policies.get(last.version) ?? current : initial;
  };
}

export interface MemoryPolicyRegistration {
  readonly status: 'unchanged' | 'registered';
  readonly version: string;
  readonly previousVersion: string | null;
  readonly rebuild: 'none' | 'queued';
  /** Projects whose memory is not on the registered policy yet (archived ones wait for their restoration). */
  readonly pendingProjects: number;
}

async function pendingProjectIds(client: Queryable, version: string): Promise<string[]> {
  const ids = (await client.query<{ id: string }>('SELECT id FROM projects WHERE memory_policy_version <> $1 ORDER BY id', [version])).rows.map(({ id }) => id);
  const live: string[] = [];
  for (const id of ids) if (!(await isProjectArchived(client, id))) live.push(id);
  return live;
}

/**
 * `mentat update`, in its migration transaction: registers the build's policy as a new explicit version when it differs from the last
 * registered one (library, a patch included, configuration, weights or rating rule), which queues the rebuild of every project; the same
 * build registers nothing. Nothing else ever registers a policy: a restart never reinterprets the past.
 */
export async function registerMemoryPolicy(client: PoolClient, definition: MemoryPolicyDefinition, now: Date): Promise<MemoryPolicyRegistration> {
  await client.query('LOCK TABLE memory_policies IN EXCLUSIVE MODE');
  const last = (await client.query<PolicyRow & { ordinal: number }>(`SELECT ${POLICY_COLUMNS}, ordinal FROM memory_policies ORDER BY ordinal DESC LIMIT 1`)).rows[0];
  if (!last) throw new Error('No memory policy is registered: the migrations of the database are incomplete.');
  const active = policyOf(last);
  if (sameMemoryPolicyDefinition(definition, active)) {
    return { status: 'unchanged', version: active.schedulerPolicyVersion, previousVersion: null, rebuild: 'none', pendingProjects: (await pendingProjectIds(client, active.schedulerPolicyVersion)).length };
  }
  const ordinal = Number(last.ordinal) + 1;
  const version = `fsrs-v${ordinal}`;
  await client.query(
    `INSERT INTO memory_policies (version, ordinal, previous_version, library_version, algorithm, recall_rule_version, configuration, registered_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [version, ordinal, active.schedulerPolicyVersion, definition.libraryVersion, definition.algorithm, definition.recallRuleVersion, JSON.stringify(definition.configuration), now],
  );
  return { status: 'registered', version, previousVersion: active.schedulerPolicyVersion, rebuild: 'queued', pendingProjects: (await pendingProjectIds(client, version)).length };
}

/** For the administrator: the registered policies, the active one last, and the projects already on it and still to migrate (counts). */
export async function readMemoryPolicyStatus(client: Queryable): Promise<{
  active: string; policies: (MemorySchedulerPolicy & { previousVersion: string | null; registeredAt: string | null })[]; migratedProjects: number; pendingProjects: number;
}> {
  const rows = (await client.query<PolicyRow & { previous_version: string | null; registered_at: Date | null }>(
    `SELECT ${POLICY_COLUMNS}, previous_version, registered_at FROM memory_policies ORDER BY ordinal`)).rows;
  const active = rows.at(-1)!.version;
  const migrated = await client.query<{ count: number }>('SELECT count(*)::int AS count FROM projects WHERE memory_policy_version = $1', [active]);
  return {
    active,
    policies: rows.map((row) => ({ ...policyOf(row), previousVersion: row.previous_version, registeredAt: row.registered_at?.toISOString() ?? null })),
    migratedProjects: migrated.rows[0]!.count,
    pendingProjects: (await pendingProjectIds(client, active)).length,
  };
}

export type ProjectMigrationOutcome = 'migrated' | 'current' | 'archived' | 'locked';

/**
 * V14: one project moves to the active policy in one transaction, under its row lock: the fact `memory_policy_migrated`, every target
 * revision its memory ever had rebuilt through the single reconstruction path from all its observations (evidence, ratings and times
 * untouched), one snapshot each referring to that fact, the current states, the project's policy, and the day's plan regenerated when it
 * has one (only proposals nobody started; a new version with `trigger: 'policy_migration'`, within the learner's single budget).
 * Repeatable: a project already on the policy is left as it is, so a resumed rebuild never duplicates a fact, a snapshot or a version.
 */
export async function migrateProjectMemoryPolicy(pool: Pool, input: { readonly projectId: string; readonly now: Date; readonly settings: ReviewPlanSettings }): Promise<ProjectMigrationOutcome> {
  const client = await pool.connect();
  let plan: { readonly accountId: string; readonly now: Date };
  try {
    await client.query('BEGIN');
    const project = (await client.query<{ account_id: string; memory_policy_version: string }>(
      'SELECT account_id, memory_policy_version FROM projects WHERE id = $1 FOR UPDATE SKIP LOCKED', [input.projectId],
    )).rows[0];
    if (!project) {
      await client.query('ROLLBACK');
      return (await pool.query('SELECT 1 FROM projects WHERE id = $1', [input.projectId])).rowCount ? 'locked' : 'current';
    }
    const active = await readActiveMemoryPolicy(client);
    if (project.memory_policy_version === active.schedulerPolicyVersion) {
      await client.query('ROLLBACK');
      return 'current';
    }
    if (await isProjectArchived(client, input.projectId)) {
      await client.query('ROLLBACK');
      return 'archived';
    }
    const event = await appendProjectEvent(client, {
      projectId: input.projectId, type: 'memory_policy_migrated', now: input.now, refs: { projectId: input.projectId },
      data: { policyVersion: active.schedulerPolicyVersion, previousPolicyVersion: project.memory_policy_version },
    });
    const revisions = await client.query<{ target_id: string; target_revision: string }>(
      `SELECT target_id, target_revision FROM memory_snapshots WHERE project_id = $1
       UNION SELECT target_id, target_revision FROM target_memory_states WHERE project_id = $1
       ORDER BY 1, 2`, [input.projectId],
    );
    const observations = await readMemoryObservations(client, input.projectId);
    const schedule = await projectSchedule(client, input.projectId, observations, active);
    for (const { target_id: targetId, target_revision: targetRevision } of revisions.rows) {
      const result = await schedule.forTarget(targetId, targetRevision);
      // The current state is only written where observations wrote one: a revision without any stays without a row (unknown).
      await client.query(
        'UPDATE target_memory_states SET last_event_seq = $4, memory = $5::jsonb, policy = $6::jsonb WHERE project_id = $1 AND target_id = $2 AND target_revision = $3',
        [input.projectId, targetId, targetRevision, event.seq, JSON.stringify(result.memory), JSON.stringify(result.policy)],
      );
      await client.query(
        `INSERT INTO memory_snapshots (id, project_id, event_id, event_seq, target_id, target_revision, memory, policy) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
        [randomUUID(), input.projectId, event.eventId, event.seq, targetId, targetRevision, JSON.stringify(result.memory), JSON.stringify(result.policy)],
      );
    }
    await client.query('UPDATE projects SET memory_policy_version = $2 WHERE id = $1', [input.projectId, active.schedulerPolicyVersion]);
    // The project's learning read model shows the migrated memory too (`GET /api/projects/:id`), as after every recalculation; the
    // concessions do not depend on the policy, so only the cache is rewritten.
    const learning = await calculateProjectLearning(client, input.projectId, input.now);
    if (learning) {
      await client.query(`INSERT INTO project_learning_cache (project_id, last_event_seq, learning) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (project_id) DO UPDATE SET last_event_seq = EXCLUDED.last_event_seq, learning = EXCLUDED.learning`,
      [input.projectId, event.seq, JSON.stringify(learning)]);
    }
    plan = { accountId: project.account_id, now: await accountNow(client, project.account_id, input.now) };
    // Only a plan of the learner's current day is regenerated; a later day is planned from the new states when it comes.
    const current = await readCurrentReviewPlan(client, plan.accountId);
    if (current && current.planDay === (await accountPlanDay(client, plan.accountId, plan.now)).planDay) {
      await ensureReviewPlanInTransaction(client, { accountId: plan.accountId, now: plan.now, settings: input.settings, policyMigration: true });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  // The plan's facts follow its transaction, as for every plan version; a stop here leaves them to the next read of the plan.
  await publishReviewPlanFacts(pool, plan.accountId, plan.now);
  return 'migrated';
}

/**
 * The background rebuild after `mentat update` registered a policy: every live project, one transaction each, until none is left or the
 * worker stops. A project locked by a learner's command, or whose migration failed (rolled back whole, logged by id only), is tried again
 * on the next run without holding back the ones after it. Returns how many were migrated.
 */
export async function migrateMemoryPolicies(pool: Pool, input: { readonly now: () => Date; readonly settings: ReviewPlanSettings; readonly stopping: () => boolean }): Promise<number> {
  const active = await readActiveMemoryPolicy(pool);
  let migrated = 0;
  for (const projectId of await pendingProjectIds(pool, active.schedulerPolicyVersion)) {
    if (input.stopping()) break;
    try {
      if (await migrateProjectMemoryPolicy(pool, { projectId, now: input.now(), settings: input.settings }) === 'migrated') migrated += 1;
    } catch (error) {
      console.error('Memory policy migration of a project failed; retried on the next run.', { projectId, error: error instanceof Error ? error.name : 'unknown' });
    }
  }
  return migrated;
}
