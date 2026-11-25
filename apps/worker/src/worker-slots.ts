import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import type { DatabaseConnection } from '@mentat/db';
import { readLimits } from '../../../packages/instance/src/limits';

interface ScheduledWork {
  readonly jobId: string;
  readonly type: string;
  readonly interactive: boolean;
  readonly workId?: string;
  readonly verificationId?: string;
}

/** A job holds its own connection; PostgreSQL releases its advisory slot after a crash. */
export class WorkerSlots {
  private readonly total: number;
  private readonly reserved: number;

  constructor(private readonly database: DatabaseConnection, private readonly now: () => Date, environment: NodeJS.ProcessEnv = process.env) {
    const limits = readLimits();
    this.total = Number(environment.MENTAT_WORKER_SLOTS || limits.workerConcurrency);
    this.reserved = Number(environment.MENTAT_WORKER_RESERVED_INTERACTIVE || limits.workerInteractiveReserved);
    if (!Number.isSafeInteger(this.total) || this.total < 1 || !Number.isSafeInteger(this.reserved) || this.reserved < 0 || this.reserved >= this.total) {
      throw new RangeError('Worker slots must be positive integers, with fewer reserved than total slots.');
    }
  }
  get capacity(): number { return this.total; }


  async recover(): Promise<void> {
    await this.database.pool.query(
      `WITH interrupted AS (
         UPDATE worker_executions e SET completed_at = $1, outcome = 'interrupted'
         WHERE completed_at IS NULL AND NOT EXISTS
           (SELECT 1 FROM pg_stat_activity a WHERE a.pid = e.backend_pid AND a.backend_start = e.backend_started_at)
         RETURNING e.id, e.work_id, e.slot
       ), reset_work AS (
         UPDATE work_items w SET queued_at = NULL
         WHERE w.status = 'accepted' AND EXISTS (SELECT 1 FROM interrupted i WHERE i.work_id = w.id AND i.slot IS NULL)
           AND NOT EXISTS (SELECT 1 FROM worker_executions e WHERE e.work_id = w.id AND e.completed_at IS NULL AND e.id NOT IN (SELECT id FROM interrupted))
       )
       UPDATE model_verifications v SET queued_at = NULL
       WHERE v.status = 'queued' AND EXISTS (SELECT 1 FROM interrupted i WHERE i.work_id = v.work_id AND i.slot IS NULL)
         AND NOT EXISTS (SELECT 1 FROM worker_executions e WHERE e.work_id = v.work_id AND e.completed_at IS NULL AND e.id NOT IN (SELECT id FROM interrupted))`,
      [this.now()],
    );
  }

  async run(work: ScheduledWork, operation: (slot: number) => Promise<void>): Promise<void> {
    const executionId = randomUUID();
    const client = await this.database.pool.connect();
    let selected: number | undefined;
    let inserted = false;
    try {
      await client.query(
        `INSERT INTO worker_executions
           (id, job_id, work_id, cycle_id, project_id, account_id, work_type, priority, queued_at, claimed_at, backend_pid, backend_started_at)
         SELECT $1, $2, COALESCE(w.id, v.work_id), COALESCE(w.cycle_id, v.cycle_id),
                COALESCE(w.project_id, v.project_id), COALESCE(w.account_id, v.requested_by_account_id),
                $3, $4, COALESCE(w.queued_at, v.queued_at, w.accepted_at, v.accepted_at, $5), $5,
                pg_backend_pid(), (SELECT backend_start FROM pg_stat_activity WHERE pid = pg_backend_pid())
         FROM (SELECT 1) source
         LEFT JOIN work_items w ON w.id = $6
         LEFT JOIN model_verifications v ON v.id = $7`,
        [executionId, work.jobId, work.type, work.interactive ? 1 : -1, this.now(), work.workId ?? null, work.verificationId ?? null],
      );
      inserted = true;
      const general = this.total - this.reserved;
      let interactive = work.interactive;
      while (selected === undefined) {
        if (!interactive && work.type === 'prepare_exercise') {
          const promoted = await client.query<{ priority: string }>('SELECT priority FROM exercise_preparations WHERE work_id=$1', [work.workId]);
          interactive = promoted.rows[0]?.priority === 'interactive';
          if (interactive) await client.query('UPDATE worker_executions SET priority=1 WHERE id=$1', [executionId]);
        }
        const candidates = interactive
          ? [...Array.from({ length: this.reserved }, (_, index) => general + index + 1), ...Array.from({ length: general }, (_, index) => index + 1)]
          : Array.from({ length: general }, (_, index) => index + 1);
        for (const slot of candidates) {
          const result = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock($1, $2) AS acquired', [1296389185, slot]);
          if (result.rows[0]?.acquired) { selected = slot; break; }
        }
        if (selected !== undefined && !interactive) {
          const waiting = await client.query<{ waiting: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM work_items w JOIN accounts a ON a.id = w.account_id
             WHERE w.status = 'accepted' AND a.deactivated_at IS NULL
               AND (w.work_type IN ('create_project', 'evaluate_exercise', 'propose_performances', 'generate_roadmap')
                 OR (w.work_type='prepare_exercise' AND EXISTS (SELECT 1 FROM exercise_preparations p WHERE p.work_id=w.id AND p.priority='interactive'))
                 OR (w.work_type='import_repository' AND EXISTS (SELECT 1 FROM repository_imports r WHERE r.work_id=w.id AND r.purpose='update' AND NOT r.automatic)))) AS waiting`,
          );
          if (waiting.rows[0]?.waiting) {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [1296389185, selected]);
            selected = undefined;
          }
        }
        if (selected === undefined) await delay(100);
      }
      await client.query('UPDATE worker_executions SET slot = $2, started_at = $3 WHERE id = $1', [executionId, selected, this.now()]);
      await operation(selected);
      await client.query(
        `UPDATE worker_executions SET completed_at = $2,
           outcome = COALESCE((SELECT status FROM work_items WHERE id = $3),
                              (SELECT status FROM model_verifications WHERE id = $4), 'completed')
         WHERE id = $1`,
        [executionId, this.now(), work.workId ?? null, work.verificationId ?? null],
      );
      await client.query(
        `SELECT pg_notify('mentat_diagnostics', json_build_object('sourceId', id, 'measurements',
          json_build_array(json_build_object('metric', 'worker.jobs', 'value', 1),
            json_build_object('metric', 'worker.errors', 'value', CASE WHEN outcome IN ('failed','error','interrupted') THEN 1 ELSE 0 END)))::text)
         FROM worker_executions WHERE id=$1`,
        [executionId],
      ).catch(() => undefined);
      await this.log(client, executionId);
    } catch (error) {
      if (inserted) await client.query(`UPDATE worker_executions SET completed_at = $2, outcome = 'failed' WHERE id = $1`, [executionId, this.now()]);
      if (inserted) await client.query(
        `SELECT pg_notify('mentat_diagnostics', json_build_object('sourceId', $1::text, 'measurements',
          json_build_array(json_build_object('metric', 'worker.jobs', 'value', 1),
            json_build_object('metric', 'worker.errors', 'value', 1)))::text)`,
        [executionId],
      ).catch(() => undefined);
      if (inserted) await this.log(client, executionId);
      throw error;
    } finally {
      try {
        if (selected !== undefined) await client.query('SELECT pg_advisory_unlock($1, $2)', [1296389185, selected]);
        client.release();
      } catch (error) {
        client.release(true);
        throw error;
      }
    }
  }

  /** Structured technical log of a job (I12): identifiers, times, type, priority, slot and outcome; never a text of the learner, a provider or a repository. */
  private async log(client: PoolClient, executionId: string): Promise<void> {
    const row = (await client.query<{ job_id: string; work_id: string | null; cycle_id: string | null; project_id: string | null; exercise_id: string | null; work_type: string; priority: number; slot: number | null;
      queued_at: Date | null; claimed_at: Date; started_at: Date | null; completed_at: Date | null; outcome: string | null }>(
      `SELECT e.job_id, e.work_id, e.cycle_id, e.project_id, r.exercise_id, e.work_type, e.priority, e.slot, e.queued_at, e.claimed_at, e.started_at, e.completed_at, e.outcome
       FROM worker_executions e LEFT JOIN exercise_evaluation_runs r ON r.id = e.cycle_id WHERE e.id = $1`, [executionId]).catch(() => null))?.rows[0];
    if (!row) return;
    console.info(JSON.stringify({
      event: 'worker_job', executionId, jobId: row.job_id, workId: row.work_id, cycleId: row.cycle_id, projectId: row.project_id, exerciseId: row.exercise_id, type: row.work_type,
      priority: row.priority, slot: row.slot, queuedAt: row.queued_at?.toISOString() ?? null, claimedAt: row.claimed_at.toISOString(), startedAt: row.started_at?.toISOString() ?? null,
      finishedAt: row.completed_at?.toISOString() ?? null, outcome: row.outcome,
    }));
  }
}
