import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { ExerciseItem } from '@mentat/engine';
import { appendProjectEvent, buildExerciseView, completedReceipt, learnerItem, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { isProjectArchived } from './object-lifecycle';
import { recordStudyActivity } from './study-activity';

/**
 * «La domanda non è chiara» (Esercizi spec, «Chiarimento sul testo»): a sub-phase of the same
 * administration, which stays `awaiting_answer`. Each round keeps question, draft, the Tutor's single
 * explanation and their instants. Rounds have no cap and never touch the pool or the contestation
 * chain; the answer that follows produces an `afterClarification` evidence.
 */

export async function askExerciseClarification(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly exerciseId: string;
    readonly question: string;
    readonly draft: string;
    readonly now: Date;
  },
): Promise<CommandOutcome & { readonly clarificationId?: string }> {
  let clarificationId: string | undefined;
  const outcome = await runCommand(
    pool,
    {
      accountId: input.accountId,
      projectId: input.projectId,
      commandId: input.commandId,
      commandType: 'ask_exercise_clarification',
      payload: { exerciseId: input.exerciseId, question: input.question, draft: input.draft },
      now: input.now,
    },
    async (scope) => {
      const { client } = scope;
      const found = await client.query<{ id: string; session_id: string | null; target_id: string; evaluation_status: string; answer: unknown }>(
        'SELECT id, session_id, target_id, evaluation_status, answer FROM exercise_administrations WHERE id = $1 AND project_id = $2 AND account_id = $3 FOR UPDATE',
        [input.exerciseId, input.projectId, input.accountId],
      );
      const exercise = found.rows[0];
      if (!exercise) return { kind: 'not_found' };
      if (exercise.evaluation_status !== 'awaiting_answer' || exercise.answer !== null) {
        return { kind: 'conflict', conflictType: 'exercise_answered', factId: exercise.id, message: 'The exercise already has an answer.' };
      }
      const open = await client.query<{ id: string }>(
        `SELECT id FROM exercise_clarifications WHERE exercise_id = $1 AND status IN ('pending', 'running')`, [exercise.id],
      );
      if (open.rows[0]) {
        return { kind: 'conflict', conflictType: 'clarification_in_progress', factId: open.rows[0].id, message: 'A clarification of this exercise is still being answered.' };
      }
      const id = randomUUID();
      await client.query(
        `INSERT INTO exercise_clarifications (id, exercise_id, account_id, project_id, round, question, status, asked_at)
         VALUES ($1, $2, $3, $4, (SELECT COALESCE(max(round), 0) + 1 FROM exercise_clarifications WHERE exercise_id = $2), $5, 'pending', $6)`,
        [id, exercise.id, input.accountId, input.projectId, input.question, input.now],
      );
      await client.query('UPDATE exercise_administrations SET answer_draft = $2, version = version + 1 WHERE id = $1', [exercise.id, input.draft]);
      const view = await buildExerciseView(client, exercise.id);
      if (!view) throw new Error('The exercise view could not be built.');
      const refs = { exerciseId: exercise.id, clarificationId: id };
      const event = await appendProjectEvent(client, {
        projectId: input.projectId, sessionId: exercise.session_id, type: 'exercise_clarification_requested',
        now: input.now, causedBy: input.commandId, refs, data: view,
      });
      // Asking about an exercise is a didactic interaction, even before any answer.
      await recordStudyActivity(client, {
        projectId: input.projectId, sessionId: exercise.session_id, commandId: input.commandId, kind: 'exercise_clarification',
        targetIds: [exercise.target_id], refs: { exerciseId: exercise.id }, now: input.now,
      });
      const receipt = completedReceipt(input, refs, event.seq);
      await storeCommand(scope, receipt, event.seq, null);
      clarificationId = id;
      return { kind: 'completed', receipt, queueWorkId: null };
    },
  );
  if (outcome.kind !== 'completed' && outcome.kind !== 'accepted') return outcome;
  // A replayed command returns the stored receipt: its round is the one to (re)process.
  const id = clarificationId ?? (outcome.receipt.refs as Record<string, string> | undefined)?.clarificationId;
  return id ? { ...outcome, clarificationId: id } : outcome;
}

/** What the Tutor may see in a clarification round: the learner's text of the item, never solution or criteria. */
export interface ClarificationContext {
  readonly clarificationId: string;
  readonly accountId: string;
  readonly projectId: string;
  readonly exerciseId: string;
  readonly question: string;
  readonly exercise: Record<string, unknown>;
  readonly previousRounds: readonly { readonly question: string; readonly explanation: string }[];
}

/**
 * Moves a `pending` round to `running`; returns null when another owner already took it or when the account is
 * deactivated (the round waits, untouched, until the account is eligible again).
 */
export async function claimExerciseClarification(pool: Pool, clarificationId: string): Promise<ClarificationContext | null> {
  const client = await pool.connect();
  let round: { id: string; exercise_id: string; account_id: string; project_id: string; question: string; round: number } | undefined;
  try {
    await client.query('BEGIN');
    const found = await client.query<{ id: string; exercise_id: string; account_id: string; project_id: string; question: string; round: number }>(
      `SELECT id, exercise_id, account_id, project_id, question, round FROM exercise_clarifications
       WHERE id = $1 AND status = 'pending' FOR UPDATE`,
      [clarificationId],
    );
    round = found.rows[0];
    if (round) {
      const account = await client.query<{ deactivated_at: Date | null }>('SELECT deactivated_at FROM accounts WHERE id = $1 FOR SHARE', [round.account_id]);
      if (!account.rows[0] || account.rows[0].deactivated_at) round = undefined;
    }
    if (round) await client.query(`UPDATE exercise_clarifications SET status = 'running' WHERE id = $1`, [clarificationId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (!round) return null;
  const administration = await pool.query<{ item: ExerciseItem }>('SELECT item FROM exercise_administrations WHERE id = $1', [round.exercise_id]);
  const item = administration.rows[0]?.item;
  if (!item) throw new Error('The clarified administration disappeared.');
  const previous = await pool.query<{ question: string; explanation: string }>(
    `SELECT question, explanation FROM exercise_clarifications WHERE exercise_id = $1 AND round < $2 AND status = 'explained' ORDER BY round`,
    [round.exercise_id, round.round],
  );
  return {
    clarificationId: round.id, accountId: round.account_id, projectId: round.project_id, exerciseId: round.exercise_id,
    question: round.question, exercise: learnerItem(item), previousRounds: previous.rows,
  };
}

/**
 * Closes a running round with the explanation or a technical failure, and publishes the same administration.
 * A deactivated account gets no new effect: its explanation is discarded and the round waits again to be
 * (re)run when the account is eligible; a technical failure closes without publishing anything to the account.
 */
export async function finishExerciseClarification(
  pool: Pool,
  clarificationId: string,
  result: { readonly explanation: string } | { readonly failure: string },
  now: Date,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<{ exercise_id: string; project_id: string; account_id: string }>(
      'SELECT exercise_id, project_id, account_id FROM exercise_clarifications WHERE id = $1', [clarificationId],
    );
    const round = found.rows[0];
    if (!round) { await client.query('ROLLBACK'); return false; }
    await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [round.project_id]);
    // A late explanation or failure of an archived project is discarded: the round closes without a fact (R14).
    if (await isProjectArchived(client, round.project_id)) {
      await client.query(`UPDATE exercise_clarifications SET status = 'failed', failure_reason = 'project_archived' WHERE id = $1 AND status IN ('pending', 'running')`, [clarificationId]);
      await client.query('COMMIT');
      return false;
    }
    const account = await client.query<{ deactivated_at: Date | null }>('SELECT deactivated_at FROM accounts WHERE id = $1 FOR SHARE', [round.account_id]);
    if (!account.rows[0] || account.rows[0].deactivated_at) {
      if ('explanation' in result) {
        await client.query(`UPDATE exercise_clarifications SET status = 'pending' WHERE id = $1 AND status = 'running'`, [clarificationId]);
      } else {
        await client.query(`UPDATE exercise_clarifications SET status = 'failed', failure_reason = $2 WHERE id = $1 AND status = 'running'`, [clarificationId, result.failure]);
      }
      await client.query('COMMIT');
      return false;
    }
    const closed = 'explanation' in result
      ? await client.query(
        `UPDATE exercise_clarifications SET status = 'explained', explanation = $2, explained_at = $3 WHERE id = $1 AND status = 'running'`,
        [clarificationId, result.explanation, now])
      : await client.query(
        `UPDATE exercise_clarifications SET status = 'failed', failure_reason = $2 WHERE id = $1 AND status IN ('pending', 'running')`,
        [clarificationId, result.failure]);
    if (closed.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
    const administration = await client.query<{ session_id: string | null }>(
      'UPDATE exercise_administrations SET version = version + 1 WHERE id = $1 RETURNING session_id', [round.exercise_id],
    );
    const view = await buildExerciseView(client, round.exercise_id);
    if (!view) throw new Error('The exercise view could not be built.');
    await appendProjectEvent(client, {
      projectId: round.project_id, sessionId: administration.rows[0]?.session_id ?? null, type: 'exercise_clarification_answered',
      now, refs: { exerciseId: round.exercise_id, clarificationId }, data: view,
    });
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * At startup, a running round is uncertain and must close even if the learner cannot sign in yet.
 * Reactivation resumes only pending rounds of that account. A running provider call may still finish.
 */
export async function listOpenExerciseClarifications(pool: Pool, reactivatedAccountId?: string): Promise<{ readonly id: string; readonly status: 'pending' | 'running' }[]> {
  const rounds = await pool.query<{ id: string; status: 'pending' | 'running' }>(
    `SELECT c.id, c.status FROM exercise_clarifications c JOIN accounts a ON a.id = c.account_id
     WHERE (c.status = 'pending' AND a.deactivated_at IS NULL AND ($1::uuid IS NULL OR c.account_id = $1))
        OR (c.status = 'running' AND $1::uuid IS NULL) ORDER BY c.asked_at`, [reactivatedAccountId ?? null],
  );
  return rounds.rows;
}
