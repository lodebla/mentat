import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { applyReminderPreferences, type ReminderChoice, type ReminderPreferences, type ReminderServices } from './reminders';
import { runLearnerCommand, type LearnerCommandResult } from './review-plan';

type Queryable = Pool | PoolClient;

/** The longest plan the learner can save: one short sentence. */
export const RETURN_PLAN_MAX_LENGTH = 200;

/** The learner's answer to the box: not the engine's `ReturnPlanDecision`, which belongs to the re-entry plan after a pause. */
export type ReturnPlanChoice = 'saved' | 'declined';

/** `GET /api/account/return-plan`: whether the box is due, the learner's choice and the saved plan. */
export interface ReturnPlanView {
  /** True from the learner's first study session, in any project, until they choose «Salva» or «Non ora». */
  readonly prompt: boolean;
  readonly decision: ReturnPlanChoice | null;
  readonly returnPlan: { readonly text: string; readonly updatedAt: string } | null;
}

interface ReturnPlanRow { decision: ReturnPlanChoice; plan_text: string | null; updated_at: Date }

async function returnPlanRow(client: Queryable, accountId: string, lock = false): Promise<ReturnPlanRow | null> {
  return (await client.query<ReturnPlanRow>(
    `SELECT decision, plan_text, updated_at FROM learner_return_plans WHERE account_id = $1${lock ? ' FOR UPDATE' : ''}`, [accountId],
  )).rows[0] ?? null;
}

/** The plan the learner saved, as they wrote it; null without one. */
export async function readSavedReturnPlanText(client: Queryable, accountId: string): Promise<string | null> {
  return (await returnPlanRow(client, accountId))?.plan_text ?? null;
}

/**
 * The learner's plan and whether to ask for it. The question is due once the account has a study session (the first «Parti da qui» or
 * «Studia questo nodo», in any project; never a review session, the roadmap approval or a login) and no choice yet. An account from
 * before V10 has no choice: it is asked once, at its next study session.
 */
export async function readReturnPlanView(client: Queryable, accountId: string): Promise<ReturnPlanView> {
  const row = await returnPlanRow(client, accountId);
  if (row) {
    return {
      prompt: false,
      decision: row.decision,
      returnPlan: row.plan_text === null ? null : { text: row.plan_text, updatedAt: row.updated_at.toISOString() },
    };
  }
  const studied = await client.query("SELECT 1 FROM learning_sessions WHERE account_id = $1 AND kind = 'study' LIMIT 1", [accountId]);
  return { prompt: (studied.rowCount ?? 0) > 0, decision: null, returnPlan: null };
}

export interface ReturnPlanReceipt {
  readonly status: 'completed';
  readonly commandId: string;
  readonly completedAt: string;
  readonly decision: ReturnPlanChoice;
  /** The reminder as «Ricordamelo alle» set it with the plan; null when the command left it alone. */
  readonly reminder: ReminderPreferences | null;
}

type SaveRefusal =
  | { readonly kind: 'channel_unavailable'; readonly channel: 'email' | 'push' }
  | { readonly kind: 'invalid_request'; readonly message: string };

/** The plan as stored: the learner's words without surrounding spaces; null when nothing is left or it is too long. */
export function normalizedReturnPlan(text: string): string | null {
  const trimmed = text.trim();
  return trimmed.length >= 1 && trimmed.length <= RETURN_PLAN_MAX_LENGTH ? trimmed : null;
}

/**
 * «Salva», from the box, «Oggi» or the settings: stores the plan and, when «Ricordamelo alle» is on, the reminder through the same
 * service as `set_reminder_preferences`, all or nothing, once per commandId. A saved plan replaces the previous one; it never comes
 * from the chat. The command log keeps a fingerprint of the text, never the text, so the plan lives only in the learner's row.
 */
export async function saveReturnPlan(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly commandId: string;
    readonly text: string;
    readonly reminder?: ReminderChoice;
    readonly services: ReminderServices;
    readonly now: Date;
  },
): Promise<LearnerCommandResult<ReturnPlanReceipt, SaveRefusal>> {
  const text = normalizedReturnPlan(input.text);
  const payload = {
    text: createHash('sha256').update(input.text).digest('hex'),
    reminder: input.reminder === undefined ? null : {
      enabled: input.reminder.enabled, channel: input.reminder.channel, localTime: input.reminder.localTime,
      ...(input.reminder.timeZone === undefined ? {} : { timeZone: input.reminder.timeZone }),
    },
  };
  return runLearnerCommand<ReturnPlanReceipt, SaveRefusal>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'save_return_plan', payload, now: input.now }, async (client) => {
      if (text === null) return { kind: 'invalid_request', message: `Write the plan in 1 to ${RETURN_PLAN_MAX_LENGTH} characters.` };
      let reminder: ReminderPreferences | null = null;
      if (input.reminder) {
        const applied = await applyReminderPreferences(client, { ...input.reminder, accountId: input.accountId, services: input.services, now: input.now });
        if (applied.kind !== 'applied') return applied;
        reminder = applied.preferences;
      }
      await client.query(
        `INSERT INTO learner_return_plans (account_id, decision, plan_text, updated_at) VALUES ($1, 'saved', $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET decision = 'saved', plan_text = EXCLUDED.plan_text, updated_at = EXCLUDED.updated_at`,
        [input.accountId, text, input.now],
      );
      return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(), decision: 'saved', reminder } };
    });
}

/**
 * «Non ora»: no plan, and the question never comes back, in any project or browser. Only the first choice of the learner is recorded:
 * once a plan is saved or the question declined (another tab, a concurrent start), another «Non ora» is refused and changes nothing.
 * The plan stays settable later with «Salva».
 */
export async function declineReturnPlan(
  pool: Pool,
  input: { readonly accountId: string; readonly commandId: string; readonly now: Date },
): Promise<LearnerCommandResult<ReturnPlanReceipt, { readonly kind: 'already_decided'; readonly decision: ReturnPlanChoice }>> {
  return runLearnerCommand<ReturnPlanReceipt, { kind: 'already_decided'; decision: ReturnPlanChoice }>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'decline_return_plan', payload: {}, now: input.now }, async (client) => {
      // Concurrent choices wait on the primary key: the later one finds the row and is refused.
      const inserted = await client.query(
        `INSERT INTO learner_return_plans (account_id, decision, plan_text, updated_at) VALUES ($1, 'declined', NULL, $2)
         ON CONFLICT (account_id) DO NOTHING`,
        [input.accountId, input.now],
      );
      if (!inserted.rowCount) return { kind: 'already_decided', decision: (await returnPlanRow(client, input.accountId))!.decision };
      return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(), decision: 'declined', reminder: null } };
    });
}

/**
 * `mentat erase --return-plan <account>`: removes the learner's plan on request without closing the account. The question stays
 * answered (no new box), «Oggi» loses its line, and the fingerprints of the plan's commands are replaced, so nothing derived from the
 * text remains; a late retry of an erased command is refused as a reused commandId. The reminder preferences stay as chosen.
 */
export async function eraseReturnPlan(pool: Pool, input: { readonly accountId: string; readonly now: Date }): Promise<'erased' | 'already_erased' | 'not_found'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [input.accountId]);
    if (!account.rowCount) {
      await client.query('ROLLBACK');
      return 'not_found';
    }
    const row = await returnPlanRow(client, input.accountId, true);
    const commands = await client.query(
      `UPDATE learner_commands SET payload = '{"erased": true}'::jsonb
       WHERE account_id = $1 AND command_type = 'save_return_plan' AND payload <> '{"erased": true}'::jsonb`,
      [input.accountId],
    );
    const hadText = row !== null && row.plan_text !== null;
    if (!hadText && !commands.rowCount) {
      await client.query('ROLLBACK');
      return 'already_erased';
    }
    if (hadText) {
      await client.query("UPDATE learner_return_plans SET decision = 'declined', plan_text = NULL, updated_at = $2 WHERE account_id = $1", [input.accountId, input.now]);
    }
    await client.query('COMMIT');
    return 'erased';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
