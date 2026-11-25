import { createHmac, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { applyReminderPreferences, type ReminderChoice, type ReminderPreferences, type ReminderServices } from './reminders';
import { runLearnerCommand, type LearnerCommandResult } from './review-plan';
import { withdrawAccountDataExports } from './data-exports';

type Queryable = Pool | PoolClient;

/** The longest plan the learner can save: one short sentence. */
export const RETURN_PLAN_MAX_LENGTH = 200;

/** The learner's answer to the box: not the engine's `ReturnPlanDecision`, which belongs to the re-entry plan after a pause. */
export type ReturnPlanChoice = 'saved' | 'declined';

/** `GET /api/account/return-plan`: whether the box is due, the learner's choice and the saved plan. */
export interface ReturnPlanView {
  /** True from the learner's first study session, in any project, until the box is shown once or a choice is made. */
  readonly prompt: boolean;
  readonly decision: ReturnPlanChoice | null;
  readonly returnPlan: { readonly text: string; readonly updatedAt: string } | null;
}

interface ReturnPlanRow { presented_at: Date | null; decision: ReturnPlanChoice | null; plan_text: string | null; updated_at: Date }

async function returnPlanRow(client: Queryable, accountId: string, lock = false): Promise<ReturnPlanRow | null> {
  return (await client.query<ReturnPlanRow>(
    `SELECT presented_at, decision, plan_text, updated_at FROM learner_return_plans WHERE account_id = $1${lock ? ' FOR UPDATE' : ''}`, [accountId],
  )).rows[0] ?? null;
}

async function hasStudySession(client: Queryable, accountId: string): Promise<boolean> {
  return ((await client.query("SELECT 1 FROM learning_sessions WHERE account_id = $1 AND kind = 'study' LIMIT 1", [accountId])).rowCount ?? 0) > 0;
}

/**
 * The learner's plan and whether to ask for it. The question is due once the account has a study session (the first «Parti da qui» or
 * «Studia questo nodo», in any project; never a review session, the roadmap approval or a login), as long as the box was never shown
 * and no choice was made. Shown once, it is not asked again: a learner who leaves without choosing sets the plan from the settings. An
 * account from before V10 has neither: it is asked once, at its next study session.
 */
export async function readReturnPlanView(client: Queryable, accountId: string): Promise<ReturnPlanView> {
  const row = await returnPlanRow(client, accountId);
  return {
    prompt: !row?.presented_at && !row?.decision && await hasStudySession(client, accountId),
    decision: row?.decision ?? null,
    returnPlan: row?.plan_text ? { text: row.plan_text, updatedAt: row.updated_at.toISOString() } : null,
  };
}

/** The instance's fingerprint key, created once: concurrent first uses agree on the stored one. */
async function fingerprintKey(pool: Pool): Promise<Buffer> {
  await pool.query('INSERT INTO instance_fingerprint_key (singleton, key) VALUES (true, $1) ON CONFLICT (singleton) DO NOTHING', [randomBytes(32)]);
  return (await pool.query<{ key: Buffer }>('SELECT key FROM instance_fingerprint_key WHERE singleton')).rows[0]!.key;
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

/** Characters a plan never carries: control characters (NUL among them) and the marks that reorder text for display. */
const FORBIDDEN = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/**
 * The plan as stored: line breaks and tabs become spaces, surrounding spaces go; null when nothing is left, it is too long, or it holds
 * a control character or a bidirectional override.
 */
export function normalizedReturnPlan(text: string): string | null {
  const plan = text.replace(/\r\n|[\r\n\t]/g, ' ').trim();
  return plan.length >= 1 && plan.length <= RETURN_PLAN_MAX_LENGTH && !FORBIDDEN.test(plan) ? plan : null;
}

/**
 * «Salva», from the box, «Oggi» or the settings: stores the plan and, when «Ricordamelo alle» is on, the reminder through the same
 * service as `set_reminder_preferences`, all or nothing, once per commandId. A saved plan replaces the previous one; it never comes
 * from the chat. The command log keeps only a keyed fingerprint of the current plan: the fingerprints of earlier plans are replaced,
 * so the plan lives only in the learner's row.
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
    text: createHmac('sha256', await fingerprintKey(pool)).update(`${input.accountId}\n${input.text}`).digest('hex'),
    reminder: input.reminder === undefined ? null : {
      enabled: input.reminder.enabled, channel: input.reminder.channel, localTime: input.reminder.localTime,
      ...(input.reminder.timeZone === undefined ? {} : { timeZone: input.reminder.timeZone }),
    },
  };
  return runLearnerCommand<ReturnPlanReceipt, SaveRefusal>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'save_return_plan', payload, now: input.now }, async (client) => {
      if (text === null) {
        return { kind: 'invalid_request', message: `Write the plan in 1 to ${RETURN_PLAN_MAX_LENGTH} characters, without control characters or direction marks.` };
      }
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
      // This command is logged after the body: every earlier save loses its fingerprint, and a late retry of one is a reused commandId.
      await client.query(
        `UPDATE learner_commands SET payload = '{"replaced": true}'::jsonb
         WHERE account_id = $1 AND command_type = 'save_return_plan' AND payload ? 'text'`,
        [input.accountId],
      );
      return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(), decision: 'saved', reminder } };
    });
}

export interface ReturnPlanPresentationReceipt {
  readonly status: 'completed';
  readonly commandId: string;
  readonly completedAt: string;
  /** True when this command recorded the presentation; false when the box had been shown or answered already, or is not due. */
  readonly presented: boolean;
}

/**
 * The box is on screen: records its one presentation. From then on the question is not due anywhere (another project, browser or
 * session); the box already shown still takes «Salva» or «Non ora». Concurrent tabs agree: the first records it.
 */
export async function presentReturnPlan(
  pool: Pool,
  input: { readonly accountId: string; readonly commandId: string; readonly now: Date },
): Promise<LearnerCommandResult<ReturnPlanPresentationReceipt>> {
  return runLearnerCommand<ReturnPlanPresentationReceipt>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'present_return_plan', payload: {}, now: input.now }, async (client) => {
      let presented = false;
      if (await hasStudySession(client, input.accountId)) {
        const recorded = await client.query(
          `INSERT INTO learner_return_plans (account_id, presented_at, updated_at) VALUES ($1, $2, $2)
           ON CONFLICT (account_id) DO UPDATE SET presented_at = EXCLUDED.presented_at
           WHERE learner_return_plans.presented_at IS NULL AND learner_return_plans.decision IS NULL`,
          [input.accountId, input.now],
        );
        presented = (recorded.rowCount ?? 0) > 0;
      }
      return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(), presented } };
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
      // Concurrent choices wait on the row: the later one finds a decision and is refused.
      const recorded = await client.query(
        `INSERT INTO learner_return_plans (account_id, decision, updated_at) VALUES ($1, 'declined', $2)
         ON CONFLICT (account_id) DO UPDATE SET decision = 'declined', updated_at = EXCLUDED.updated_at
         WHERE learner_return_plans.decision IS NULL`,
        [input.accountId, input.now],
      );
      if (!recorded.rowCount) return { kind: 'already_decided', decision: (await returnPlanRow(client, input.accountId))!.decision! };
      return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(), decision: 'declined', reminder: null } };
    });
}

/**
 * `mentat erase --return-plan <account>`: removes the learner's saved plan on request without closing the account. The question stays
 * asked (it never comes back), no choice is invented, «Oggi» loses its line, and the plan's command fingerprints are replaced, so nothing
 * derived from the text remains; a late retry of an erased command is refused as a reused commandId. Without a saved plan there is
 * nothing to erase. The reminder preferences stay as chosen.
 */
export async function eraseReturnPlan(pool: Pool, input: { readonly accountId: string; readonly now: Date }): Promise<'erased' | 'no_plan' | 'not_found'> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [input.accountId]);
    const row = account.rowCount ? await returnPlanRow(client, input.accountId, true) : null;
    if (!account.rowCount || !row?.plan_text) {
      await client.query('ROLLBACK');
      return account.rowCount ? 'no_plan' : 'not_found';
    }
    await client.query(
      `UPDATE learner_return_plans SET decision = NULL, plan_text = NULL, presented_at = COALESCE(presented_at, $2), updated_at = $2
       WHERE account_id = $1`,
      [input.accountId, input.now],
    );
    await client.query(
      `UPDATE learner_commands SET payload = '{"erased": true}'::jsonb WHERE account_id = $1 AND command_type = 'save_return_plan'`,
      [input.accountId],
    );
    // A personal export holding the erased plan is no longer downloadable (F22).
    await withdrawAccountDataExports(client, input.accountId, input.now);
    await client.query('COMMIT');
    return 'erased';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
