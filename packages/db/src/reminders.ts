import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { decideReminder, type ReminderChannel, type ReminderDecision, type ReminderLimits } from '@mentat/engine';
import { readReviewQueue, runLearnerCommand, type LearnerCommandResult } from './review-plan';
import { readLastStudyActivity } from './study-activity';

type Queryable = Pool | PoolClient;

/** The reminder services the instance has configured: a channel is offered only when its service is. */
export interface ReminderServices {
  readonly email: boolean;
  readonly push: boolean;
}

export interface ReminderPreferences {
  readonly enabled: boolean;
  readonly channel: ReminderChannel | null;
  readonly localTime: string | null;
  readonly timeZone: string;
}

export interface ReminderPreferencesSnapshot extends ReminderPreferences {
  readonly availableChannels: ReminderChannel[];
  readonly delivery: { readonly lastCheckedAt: string | null; readonly state: 'idle' | 'stopped_until_study'; readonly unansweredCount: number };
}

const DEFAULT_PREFERENCES: ReminderPreferences = { enabled: false, channel: null, localTime: null, timeZone: 'UTC' };

interface PreferenceRow { enabled: boolean; channel: ReminderChannel | null; local_time: string | null; time_zone: string; last_checked_at: Date | null }

async function preferenceRow(client: Queryable, accountId: string): Promise<PreferenceRow | null> {
  return (await client.query<PreferenceRow>(
    'SELECT enabled, channel, local_time, time_zone, last_checked_at FROM learner_reminder_preferences WHERE account_id = $1', [accountId],
  )).rows[0] ?? null;
}

/** True when the zone is an IANA name this runtime knows. */
export function isKnownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The channels this learner can receive now. Email needs the instance service and a verified address of the account; push belongs
 * to the push service and its subscriptions, never to the email address.
 */
export async function availableReminderChannels(client: Queryable, accountId: string, services: ReminderServices): Promise<ReminderChannel[]> {
  const channels: ReminderChannel[] = [];
  if (services.email) {
    const verified = await client.query("SELECT 1 FROM accounts WHERE id = $1 AND email <> '' AND email_verified_at IS NOT NULL", [accountId]);
    if (verified.rowCount) channels.push('email');
  }
  if (services.push) channels.push('push');
  return channels;
}

/**
 * The learner's reminders as the rule reads them: the confirmed ones (unanswered until effective study, never a login or a received
 * reminder), the ones of unknown outcome (they spend their day, never count as unanswered) and the latest certain failure.
 */
async function reminderHistory(client: Queryable, accountId: string): Promise<{
  sentAt: Date[]; inFlightAt: Date[]; lastFailedAt: Date | undefined; unanswered: number; lastStudyActivityAt: Date | undefined;
}> {
  const activity = await readLastStudyActivity(client, accountId);
  const lastStudyActivityAt = activity ? new Date(activity.occurredAt) : undefined;
  const deliveries = await client.query<{ scheduled_at: Date; status: string }>(
    "SELECT scheduled_at, status FROM reminder_deliveries WHERE account_id = $1 AND status IN ('sending', 'sent') ORDER BY scheduled_at", [accountId],
  );
  const sentAt = deliveries.rows.flatMap(({ scheduled_at, status }) => (status === 'sent' ? [scheduled_at] : []));
  const inFlightAt = deliveries.rows.flatMap(({ scheduled_at, status }) => (status === 'sending' ? [scheduled_at] : []));
  const failed = await client.query<{ at: Date | null }>("SELECT max(scheduled_at) AS at FROM reminder_deliveries WHERE account_id = $1 AND status = 'failed'", [accountId]);
  const unanswered = sentAt.filter((sent) => !lastStudyActivityAt || sent.getTime() > lastStudyActivityAt.getTime()).length;
  return { sentAt, inFlightAt, lastFailedAt: failed.rows[0]?.at ?? undefined, unanswered, lastStudyActivityAt };
}

/** `GET /api/account/reminder-preferences`: the learner's choice, the channels offered and the state of the deliveries. */
export async function readReminderPreferences(
  client: Queryable,
  input: { readonly accountId: string; readonly services: ReminderServices; readonly limits: ReminderLimits },
): Promise<ReminderPreferencesSnapshot> {
  const row = await preferenceRow(client, input.accountId);
  const { unanswered } = await reminderHistory(client, input.accountId);
  return {
    ...(row ? { enabled: row.enabled, channel: row.channel, localTime: row.local_time, timeZone: row.time_zone } : DEFAULT_PREFERENCES),
    availableChannels: await availableReminderChannels(client, input.accountId, input.services),
    delivery: {
      lastCheckedAt: row?.last_checked_at?.toISOString() ?? null,
      state: unanswered >= input.limits.stopAfterUnanswered ? 'stopped_until_study' : 'idle',
      unansweredCount: unanswered,
    },
  };
}

export interface ReminderPreferencesReceipt {
  readonly status: 'completed';
  readonly commandId: string;
  readonly completedAt: string;
  readonly preferences: ReminderPreferences;
}

export type SetReminderPreferencesOutcome = LearnerCommandResult<
  ReminderPreferencesReceipt,
  { readonly kind: 'channel_unavailable'; readonly channel: ReminderChannel } | { readonly kind: 'invalid_request'; readonly message: string }
>;

/**
 * Opt-in, hour, single channel and time zone of the review reminder, once per commandId. Enabling needs a channel this learner can
 * receive now and an hour; disabling keeps the last choice. The time zone falls back to the stored one, then to UTC.
 */
export async function setReminderPreferences(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly commandId: string;
    readonly enabled: boolean;
    readonly channel: ReminderChannel | null;
    readonly localTime: string | null;
    readonly timeZone?: string;
    readonly services: ReminderServices;
    readonly now: Date;
  },
): Promise<SetReminderPreferencesOutcome> {
  const payload = { enabled: input.enabled, channel: input.channel, localTime: input.localTime, ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }) };
  return runLearnerCommand<ReminderPreferencesReceipt, { kind: 'channel_unavailable'; channel: ReminderChannel } | { kind: 'invalid_request'; message: string }>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'set_reminder_preferences', payload, now: input.now }, async (client) => {
      if (input.timeZone !== undefined && !isKnownTimeZone(input.timeZone)) return { kind: 'invalid_request', message: 'The time zone must be an IANA name such as Europe/Rome.' };
      if (input.enabled) {
        if (!input.channel || !input.localTime) return { kind: 'invalid_request', message: 'Choose one channel and the hour to enable the reminder.' };
        if (!(await availableReminderChannels(client, input.accountId, input.services)).includes(input.channel)) return { kind: 'channel_unavailable', channel: input.channel };
      }
      const stored = await client.query<{ time_zone: string }>(
        `INSERT INTO learner_reminder_preferences (account_id, enabled, channel, local_time, time_zone, updated_at)
         VALUES ($1, $2, $3, $4, COALESCE($5, 'UTC'), $6)
         ON CONFLICT (account_id) DO UPDATE SET enabled = EXCLUDED.enabled, channel = EXCLUDED.channel, local_time = EXCLUDED.local_time,
           time_zone = COALESCE($5, learner_reminder_preferences.time_zone), updated_at = EXCLUDED.updated_at
         RETURNING time_zone`,
        [input.accountId, input.enabled, input.channel, input.localTime, input.timeZone ?? null, input.now],
      );
      return {
        kind: 'completed',
        receipt: {
          status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(),
          preferences: { enabled: input.enabled, channel: input.channel, localTime: input.localTime, timeZone: stored.rows[0]!.time_zone },
        },
      };
    });
}

/** The learners whose reminder a job must evaluate: those who opted in. */
export async function listReminderAccounts(client: Queryable): Promise<string[]> {
  return (await client.query<{ account_id: string }>('SELECT account_id FROM learner_reminder_preferences WHERE enabled ORDER BY account_id')).rows.map(({ account_id }) => account_id);
}

/** Records the check of every learner who opted out, in one statement: their reminder is never sent, so it needs no job. */
export async function recordOptedOutReminderChecks(client: Queryable, now: Date): Promise<void> {
  await client.query('UPDATE learner_reminder_preferences SET last_checked_at = GREATEST(COALESCE(last_checked_at, $1), $1) WHERE NOT enabled', [now]);
}

/** A reminder to hand to its channel: the address stays in memory, never in a log. */
export interface ClaimedReminder {
  readonly deliveryId: string;
  readonly channel: ReminderChannel;
  readonly email: string;
  readonly localDate: string;
}

/**
 * Evaluates one learner's reminder now, serialized per learner so concurrent jobs and redeliveries never exceed the daily limit: the
 * check is recorded, and a delivery is claimed only when the rule allows it. The caller hands the claimed reminder to its channel and
 * records a known outcome with `finishReminderDelivery`; a delivery of unknown outcome stays `sending`.
 */
export async function claimReminder(
  pool: Pool,
  input: { readonly accountId: string; readonly now: Date; readonly services: ReminderServices; readonly limits: ReminderLimits },
): Promise<{ readonly decision: ReminderDecision | { readonly send: false; readonly reason: 'no_preferences' }; readonly claimed: ClaimedReminder | null }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-reminder:${input.accountId}`]);
    const account = (await client.query<{ email: string; deactivated_at: Date | null }>(
      'SELECT email, deactivated_at FROM accounts WHERE id = $1', [input.accountId],
    )).rows[0];
    const row = account ? await preferenceRow(client, input.accountId) : null;
    if (!account || !row) {
      await client.query('ROLLBACK');
      return { decision: { send: false, reason: 'no_preferences' }, claimed: null };
    }
    await client.query(
      'UPDATE learner_reminder_preferences SET last_checked_at = GREATEST(COALESCE(last_checked_at, $2), $2) WHERE account_id = $1',
      [input.accountId, input.now],
    );
    let decision: ReminderDecision;
    if (!row.enabled || !row.channel || !row.local_time) {
      decision = account.deactivated_at ? { send: false, reason: 'account_inactive' } : { send: false, reason: 'not_opted_in' };
    } else {
      const available = await availableReminderChannels(client, input.accountId, input.services);
      const { sentAt, inFlightAt, lastFailedAt, lastStudyActivityAt } = await reminderHistory(client, input.accountId);
      decision = decideReminder({
        accountActive: account.deactivated_at === null,
        optedIn: true,
        channel: row.channel,
        availableChannels: { email: available.includes('email'), push: available.includes('push') },
        localTime: row.local_time,
        timeZone: row.time_zone,
        // Only reviews the learner can actually do now count as due: never a number shown to the learner.
        dueReviewCount: account.deactivated_at === null ? (await readReviewQueue(client, input.accountId, input.now)).items.length : 0,
        sentAt,
        inFlightAt,
        lastFailedAt,
        lastStudyActivityAt,
      }, input.now, input.limits);
    }
    if (!decision.send) {
      await client.query('COMMIT');
      return { decision, claimed: null };
    }
    const deliveryId = randomUUID();
    await client.query(
      `INSERT INTO reminder_deliveries (id, account_id, channel, local_date, ordinal, status, scheduled_at)
       VALUES ($1, $2, $3, $4::date, (SELECT COALESCE(max(ordinal), 0) + 1 FROM reminder_deliveries WHERE account_id = $2 AND local_date = $4::date), 'sending', $5)`,
      [deliveryId, input.accountId, decision.channel, decision.localDate, input.now],
    );
    await client.query('COMMIT');
    return { decision, claimed: { deliveryId, channel: decision.channel, email: account.email, localDate: decision.localDate } };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Records the channel's outcome: a failed handover frees the day's slot for a later job, a sent one counts as unanswered until study. */
export async function finishReminderDelivery(pool: Pool, input: { readonly deliveryId: string; readonly sent: boolean; readonly now: Date }): Promise<void> {
  await pool.query(
    "UPDATE reminder_deliveries SET status = $2, sent_at = CASE WHEN $2 = 'sent' THEN $3::timestamptz ELSE NULL END WHERE id = $1 AND status = 'sending'",
    [input.deliveryId, input.sent ? 'sent' : 'failed', input.now],
  );
}
