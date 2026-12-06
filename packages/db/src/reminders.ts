import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { decideReminder, type ReminderChannel, type ReminderDecision, type ReminderLimits } from '@mentat/engine';
import { readAccountTimeZone, storableTimeZone, INVALID_TIME_ZONE_MESSAGE } from './account-time-zone';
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
  /** TZ: the account's zone (UTC while it has none), the same the plan day counts in; not a setting of the reminder. */
  readonly timeZone: string;
}

export type PushPermission = 'default' | 'granted' | 'denied';

export interface ReminderPreferencesSnapshot extends ReminderPreferences {
  readonly availableChannels: ReminderChannel[];
  /** V08: the browser permission the learner reported and whether a push subscription of theirs is stored. */
  readonly push: { readonly permission: PushPermission; readonly subscribed: boolean };
  readonly delivery: { readonly lastCheckedAt: string | null; readonly state: 'idle' | 'stopped_until_study'; readonly unansweredCount: number };
}

const DEFAULT_PREFERENCES = { enabled: false, channel: null, localTime: null } as const;

interface PreferenceRow { enabled: boolean; channel: ReminderChannel | null; local_time: string | null; time_zone: string; last_checked_at: Date | null }

async function preferenceRow(client: Queryable, accountId: string): Promise<PreferenceRow | null> {
  return (await client.query<PreferenceRow>(
    `SELECT p.enabled, p.channel, p.local_time, COALESCE(a.time_zone, 'UTC') AS time_zone, p.last_checked_at
     FROM learner_reminder_preferences p JOIN accounts a ON a.id = p.account_id WHERE p.account_id = $1`, [accountId],
  )).rows[0] ?? null;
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
  if (services.push) {
    const subscribed = await client.query('SELECT 1 FROM learner_push_subscriptions WHERE account_id = $1 AND endpoint IS NOT NULL', [accountId]);
    if (subscribed.rowCount) channels.push('push');
  }
  return channels;
}

/**
 * The learner's reminders as the rule reads them: the confirmed ones (unanswered until effective study, never a login or a received
 * reminder), the ones that spend their day without counting as unanswered (outcome unknown, or refused by the channel for a reason a
 * retry the same day cannot fix) and the latest certain failure.
 */
async function reminderHistory(client: Queryable, accountId: string): Promise<{
  sentAt: Date[]; inFlightAt: Date[]; lastFailedAt: Date | undefined; unanswered: number; lastStudyActivityAt: Date | undefined;
}> {
  const activity = await readLastStudyActivity(client, accountId);
  const lastStudyActivityAt = activity ? new Date(activity.occurredAt) : undefined;
  const deliveries = await client.query<{ scheduled_at: Date; status: string }>(
    "SELECT scheduled_at, status FROM reminder_deliveries WHERE account_id = $1 AND status IN ('sending', 'sent', 'refused') ORDER BY scheduled_at", [accountId],
  );
  const sentAt = deliveries.rows.flatMap(({ scheduled_at, status }) => (status === 'sent' ? [scheduled_at] : []));
  const inFlightAt = deliveries.rows.flatMap(({ scheduled_at, status }) => (status === 'sent' ? [] : [scheduled_at]));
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
  const push = (await client.query<{ permission: PushPermission; subscribed: boolean }>(
    'SELECT permission, endpoint IS NOT NULL AS subscribed FROM learner_push_subscriptions WHERE account_id = $1', [input.accountId],
  )).rows[0];
  return {
    ...(row ? { enabled: row.enabled, channel: row.channel, localTime: row.local_time } : DEFAULT_PREFERENCES),
    timeZone: row?.time_zone ?? (await readAccountTimeZone(client, input.accountId)) ?? 'UTC',
    availableChannels: await availableReminderChannels(client, input.accountId, input.services),
    push: { permission: push?.permission ?? 'default', subscribed: push?.subscribed ?? false },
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

type ReminderPreferencesRefusal = { readonly kind: 'channel_unavailable'; readonly channel: ReminderChannel } | { readonly kind: 'invalid_request'; readonly message: string };

export type SetReminderPreferencesOutcome = LearnerCommandResult<ReminderPreferencesReceipt, ReminderPreferencesRefusal>;

/**
 * A choice of the reminder as the learner sends it: opt-in, one channel, the hour and optionally a time zone, which is the account's
 * (TZ: the same one the profile shows and the plan day counts in).
 */
export interface ReminderChoice {
  readonly enabled: boolean;
  readonly channel: ReminderChannel | null;
  readonly localTime: string | null;
  readonly timeZone?: string;
}

/**
 * Applies a reminder choice inside the caller's transaction (`set_reminder_preferences`, and V10's «Ricordamelo alle» with the plan).
 * Enabling needs a channel this learner can receive now and an hour; disabling keeps the last choice. A time zone sent with it becomes
 * the account's; without one the account's stays (UTC while it has none). A refusal writes nothing.
 */
export async function applyReminderPreferences(
  client: PoolClient,
  input: ReminderChoice & { readonly accountId: string; readonly services: ReminderServices; readonly now: Date },
): Promise<{ readonly kind: 'applied'; readonly preferences: ReminderPreferences } | ReminderPreferencesRefusal> {
  const timeZone = input.timeZone === undefined ? null : await storableTimeZone(client, input.timeZone);
  if (input.timeZone !== undefined && timeZone === null) return { kind: 'invalid_request', message: INVALID_TIME_ZONE_MESSAGE };
  if (input.enabled) {
    if (!input.channel || !input.localTime) return { kind: 'invalid_request', message: 'Choose one channel and the hour to enable the reminder.' };
    if (!(await availableReminderChannels(client, input.accountId, input.services)).includes(input.channel)) return { kind: 'channel_unavailable', channel: input.channel };
  }
  if (timeZone !== null) await client.query('UPDATE accounts SET time_zone = $2 WHERE id = $1', [input.accountId, timeZone]);
  await client.query(
    `INSERT INTO learner_reminder_preferences (account_id, enabled, channel, local_time, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (account_id) DO UPDATE SET enabled = EXCLUDED.enabled, channel = EXCLUDED.channel, local_time = EXCLUDED.local_time,
       updated_at = EXCLUDED.updated_at`,
    [input.accountId, input.enabled, input.channel, input.localTime, input.now],
  );
  return { kind: 'applied', preferences: { enabled: input.enabled, channel: input.channel, localTime: input.localTime, timeZone: (await readAccountTimeZone(client, input.accountId)) ?? 'UTC' } };
}

/** Opt-in, hour, single channel and time zone of the review reminder, once per commandId (`applyReminderPreferences`). */
export async function setReminderPreferences(
  pool: Pool,
  input: ReminderChoice & { readonly accountId: string; readonly commandId: string; readonly services: ReminderServices; readonly now: Date },
): Promise<SetReminderPreferencesOutcome> {
  const payload = { enabled: input.enabled, channel: input.channel, localTime: input.localTime, ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }) };
  return runLearnerCommand<ReminderPreferencesReceipt, ReminderPreferencesRefusal>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'set_reminder_preferences', payload, now: input.now }, async (client) => {
      const applied = await applyReminderPreferences(client, input);
      if (applied.kind !== 'applied') return applied;
      return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(), preferences: applied.preferences } };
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
  /** V08: the learner's own subscription when the channel is push. */
  readonly push: PushSubscriptionTarget | null;
  readonly localDate: string;
  /** V10: the learner's «se… allora» plan as saved when the reminder is claimed, repeated in the message; null without one. */
  readonly returnPlan: string | null;
}

export interface PushSubscriptionTarget {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

type ReminderEvaluationInput = { readonly accountId: string; readonly now: Date; readonly services: ReminderServices; readonly limits: ReminderLimits };
type ReminderEvaluation = { readonly decision: ReminderDecision | { readonly send: false; readonly reason: 'no_preferences' }; readonly claimed: ClaimedReminder | null };

/**
 * Evaluates one learner's reminder now and records the check, without claiming anything: the worker runs it outside its slots, and
 * asks for a slot only when the rule says a reminder is due. Nothing is spent if the slot never comes.
 */
export async function checkReminder(pool: Pool, input: ReminderEvaluationInput): Promise<ReminderEvaluation['decision']> {
  return (await evaluateReminder(pool, input, false)).decision;
}

/**
 * Evaluates one learner's reminder now, serialized per learner so concurrent jobs and redeliveries never exceed the daily limit: the
 * check is recorded, and a delivery is claimed only when the rule allows it. The worker calls it once it holds the slot the delivery
 * runs in, right before handing the reminder to its channel, so the decision is the one of that moment. The caller hands the claimed
 * reminder to its channel and records a known outcome with `finishReminderDelivery`; a delivery of unknown outcome stays `sending`.
 *
 * V12: the account row is read under a shared lock, so a job prepared before a deactivation (queued, waiting for a slot, or the retry of
 * a failed delivery) claims nothing once the deactivation is committed, and a deactivation waits for a claim in progress.
 */
export async function claimReminder(pool: Pool, input: ReminderEvaluationInput): Promise<ReminderEvaluation> {
  return evaluateReminder(pool, input, true);
}

async function evaluateReminder(pool: Pool, input: ReminderEvaluationInput, claim: boolean): Promise<ReminderEvaluation> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-reminder:${input.accountId}`]);
    const account = (await client.query<{ email: string; deactivated_at: Date | null }>(
      'SELECT email, deactivated_at FROM accounts WHERE id = $1 FOR SHARE', [input.accountId],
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
        // Only reviews the learner can actually do now count as due: never a number shown to the learner. A review a quick session or a
        // continuation left halfway is still one to do: only the ordinary review's holds leave the count.
        dueReviewCount: account.deactivated_at === null ? (await readReviewQueue(client, input.accountId, input.now, 'ordinary')).items.length : 0,
        sentAt,
        inFlightAt,
        lastFailedAt,
        lastStudyActivityAt,
      }, input.now, input.limits);
    }
    if (!decision.send || !claim) {
      await client.query('COMMIT');
      return { decision, claimed: null };
    }
    const deliveryId = randomUUID();
    await client.query(
      `INSERT INTO reminder_deliveries (id, account_id, channel, local_date, ordinal, status, scheduled_at)
       VALUES ($1, $2, $3, $4::date, (SELECT COALESCE(max(ordinal), 0) + 1 FROM reminder_deliveries WHERE account_id = $2 AND local_date = $4::date), 'sending', $5)`,
      [deliveryId, input.accountId, decision.channel, decision.localDate, input.now],
    );
    const push = decision.channel === 'push'
      ? (await client.query<{ endpoint: string; p256dh: string; auth: string }>(
        'SELECT endpoint, p256dh, auth FROM learner_push_subscriptions WHERE account_id = $1 AND endpoint IS NOT NULL', [input.accountId],
      )).rows.map(({ endpoint, p256dh, auth }) => ({ endpoint, keys: { p256dh, auth } }))[0] ?? null
      : null;
    const returnPlan = (await client.query<{ plan_text: string | null }>(
      'SELECT plan_text FROM learner_return_plans WHERE account_id = $1', [input.accountId],
    )).rows[0]?.plan_text ?? null;
    await client.query('COMMIT');
    return { decision, claimed: { deliveryId, channel: decision.channel, email: account.email, push, localDate: decision.localDate, returnPlan } };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Records the channel's outcome: a sent one counts as unanswered until study; a failed handover frees the day's slot for a later job
 * after the configured wait; a refused one (a reason a retry the same day cannot fix) spends the day. The code of a failure is kept for
 * Diagnostica, never an address or an endpoint.
 */
export async function finishReminderDelivery(
  pool: Pool,
  input: { readonly deliveryId: string; readonly outcome: 'sent' | 'failed' | 'refused'; readonly failureCode?: string; readonly now: Date },
): Promise<void> {
  await pool.query(
    `UPDATE reminder_deliveries SET status = $2, sent_at = CASE WHEN $2 = 'sent' THEN $3::timestamptz ELSE NULL END, failure_code = $4
     WHERE id = $1 AND status = 'sending'`,
    [input.deliveryId, input.outcome, input.now, input.outcome === 'sent' ? null : input.failureCode ?? null],
  );
}

/** Diagnostica: the deliveries of a channel refused since `since`, and their codes; never a learner. */
export async function recentReminderRefusals(
  client: Queryable,
  input: { readonly channel: ReminderChannel; readonly since: Date },
): Promise<{ readonly count: number; readonly codes: readonly string[] }> {
  const rows = (await client.query<{ code: string; count: string }>(
    `SELECT COALESCE(failure_code, 'UNKNOWN') AS code, count(*) AS count FROM reminder_deliveries
     WHERE channel = $1 AND status = 'refused' AND scheduled_at >= $2 GROUP BY 1 ORDER BY 1`,
    [input.channel, input.since],
  )).rows;
  return { count: rows.reduce((sum, { count }) => sum + Number(count), 0), codes: rows.map(({ code }) => code) };
}

export interface PushSubscriptionReceipt {
  readonly status: 'completed';
  readonly commandId: string;
  readonly completedAt: string;
  readonly push: { readonly permission: PushPermission; readonly subscribed: boolean };
}

type PushSubscriptionRefusal = { readonly kind: 'push_unavailable' } | { readonly kind: 'invalid_request'; readonly message: string };

/**
 * A subscription that can never be delivered to is removed, so push stops being offered: the push service reports it gone (404/410),
 * its endpoint no longer passes the egress checks, or its keys are unusable. The permission stays as the browser reported it, and
 * nothing falls back to email. A newer subscription of the learner is left alone.
 */
export async function dropPushSubscription(client: Queryable, input: { readonly accountId: string; readonly endpoint: string; readonly now: Date }): Promise<void> {
  await client.query(
    'UPDATE learner_push_subscriptions SET endpoint = NULL, p256dh = NULL, auth = NULL, updated_at = $3 WHERE account_id = $1 AND endpoint = $2',
    [input.accountId, input.endpoint, input.now],
  );
}

/**
 * V08: records the browser permission and the learner's own push subscription, once per commandId. Only a granted permission carries a
 * subscription, and only on a configured service with an allowed endpoint; `subscription: null` removes it, which disables the push
 * channel and never falls back to email. An endpoint registered again by another account moves to it: a browser serves one account.
 */
export async function setPushSubscription(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly commandId: string;
    readonly permission: PushPermission;
    readonly subscription: PushSubscriptionTarget | null;
    readonly pushAvailable: boolean;
    readonly endpointAllowed: boolean;
    readonly now: Date;
  },
): Promise<LearnerCommandResult<PushSubscriptionReceipt, PushSubscriptionRefusal>> {
  // The command log keeps only a fingerprint: a retry still replays, and a removed subscription leaves nothing that reaches the browser.
  const payload = {
    permission: input.permission,
    subscription: input.subscription
      ? createHash('sha256').update(`${input.subscription.endpoint}\n${input.subscription.keys.p256dh}\n${input.subscription.keys.auth}`).digest('hex')
      : null,
  };
  return runLearnerCommand<PushSubscriptionReceipt, PushSubscriptionRefusal>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'set_push_subscription', payload, now: input.now }, async (client) => {
      if (input.subscription) {
        if (input.permission !== 'granted') return { kind: 'invalid_request', message: 'A push subscription needs the permission granted by the browser.' };
        if (!input.pushAvailable) return { kind: 'push_unavailable' };
        if (!input.endpointAllowed) return { kind: 'invalid_request', message: 'The push endpoint is not a push service this instance delivers to.' };
        await client.query('DELETE FROM learner_push_subscriptions WHERE endpoint = $1 AND account_id <> $2', [input.subscription.endpoint, input.accountId]);
      }
      await client.query(
        `INSERT INTO learner_push_subscriptions (account_id, permission, endpoint, p256dh, auth, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id) DO UPDATE SET permission = EXCLUDED.permission, endpoint = EXCLUDED.endpoint, p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth, updated_at = EXCLUDED.updated_at`,
        [input.accountId, input.permission, input.subscription?.endpoint ?? null, input.subscription?.keys.p256dh ?? null, input.subscription?.keys.auth ?? null, input.now],
      );
      return {
        kind: 'completed',
        receipt: { status: 'completed', commandId: input.commandId, completedAt: input.now.toISOString(), push: { permission: input.permission, subscribed: input.subscription !== null } },
      };
    });
}
