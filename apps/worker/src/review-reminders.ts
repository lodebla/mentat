import { createTransport, type Transporter } from 'nodemailer';
import type { PgBoss } from 'pg-boss';
import { reminderMessage, returnPlanSentence, type ReminderLimits } from '@mentat/engine';
import {
  checkReminder, claimReminder, dropPushSubscription, finishReminderDelivery, listReminderAccounts, pushConfiguration, recordOptedOutReminderChecks,
  reviewReminderQueue, type ClaimedReminder, type DatabaseConnection, type ReminderServices,
} from '@mentat/db';
import { testEgressBoundary } from '@mentat/egress';
import { sendWebPush } from './web-push';

export interface ReviewReminderJob {
  readonly accountId: string;
}

interface SmtpConfiguration {
  readonly url: string;
  readonly from: string;
}

function smtpConfiguration(environment: NodeJS.ProcessEnv): SmtpConfiguration | null {
  const url = environment.MENTAT_SMTP_URL?.trim();
  const from = environment.MENTAT_SMTP_FROM?.trim();
  return url && from ? { url, from } : null;
}

/** The services the worker can deliver through: email when the instance configured SMTP, push with its VAPID keys (V08). */
export function workerReminderServices(environment: NodeJS.ProcessEnv = process.env): ReminderServices {
  return { email: smtpConfiguration(environment) !== null, push: pushConfiguration(environment) !== null };
}

/** The push notification: the same message as the email, for the browser to show; opening it only opens the app. */
async function sendReminderPush(claimed: ClaimedReminder, environment: NodeJS.ProcessEnv): Promise<void> {
  const configuration = pushConfiguration(environment);
  if (!configuration || !claimed.push) throw Object.assign(new Error('Push delivery is not configured.'), { code: 'PUSH_UNAVAILABLE' });
  const appUrl = environment.MENTAT_PUBLIC_URL?.trim() || null;
  const message = reminderMessage({ returnPlan: claimed.returnPlan === null ? null : returnPlanSentence(claimed.returnPlan), appUrl });
  await sendWebPush(claimed.push, JSON.stringify({ title: message.subject, body: message.text, url: appUrl }), configuration, testEgressBoundary(environment));
}

let transport: { readonly url: string; readonly transporter: Transporter } | null = null;

/**
 * An unreachable or silent server must not hold a worker slot for nodemailer's defaults (2 minutes to connect, 30 seconds to greet):
 * connecting and greeting give up within seconds. A server that took the message keeps the 10 minutes RFC 5321 allows it to
 * acknowledge, so a slow filter still ends in a confirmed delivery.
 */
const SMTP_TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10 * 60_000 } as const;

/** `returnPlan`: the learner's plan as saved when the reminder was claimed; a later change reaches the next reminder, never a sent one. */
export async function sendReminderEmail(to: string, environment: NodeJS.ProcessEnv, returnPlan: string | null = null): Promise<void> {
  const smtp = smtpConfiguration(environment);
  if (!smtp) throw new Error('Email delivery is not configured.');
  if (transport?.url !== smtp.url) transport = { url: smtp.url, transporter: createTransport({ url: smtp.url, ...SMTP_TIMEOUTS }) };
  const message = reminderMessage({ returnPlan: returnPlan === null ? null : returnPlanSentence(returnPlan), appUrl: environment.MENTAT_PUBLIC_URL?.trim() || null });
  await transport.transporter.sendMail({ from: smtp.from, to, subject: message.subject, text: message.text });
}

/**
 * Asks for one evaluation of every learner who opted in, each as its own background job; the opted-out ones are checked at once,
 * without a job. A job is never retried: the next minute evaluates the learner again, and the rule decides when a failure may be.
 */
export async function scheduleReviewReminders(database: DatabaseConnection, boss: PgBoss, now: Date): Promise<void> {
  await recordOptedOutReminderChecks(database.pool, now);
  for (const accountId of await listReminderAccounts(database.pool)) {
    await boss.send(reviewReminderQueue, { accountId } satisfies ReviewReminderJob, { retryLimit: 0, expireInSeconds: 300 });
  }
}

/**
 * True when the server certainly did not take the message: it answered with a refusal, the session never reached its greeting (name
 * not resolved, connection refused or unreachable, connection or greeting timeout), or it failed in the TLS upgrade or the
 * authentication, both before any envelope. Any other failure, such as a connection closed or silent after the message was written,
 * may follow a message the server already took.
 */
export function certainlyNotDelivered(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, responseCode, timeoutType, originalCode } = error as { code?: unknown; responseCode?: unknown; timeoutType?: unknown; originalCode?: unknown };
  if (typeof responseCode === 'number' && responseCode >= 400) return true;
  if (code === 'EDNS' || code === 'ETLS' || code === 'EAUTH') return true;
  if (code === 'ETIMEDOUT') return timeoutType === 'CONNECT_TIMEOUT' || timeoutType === 'GREETING_TIMEOUT';
  return code === 'ESOCKET' && (originalCode === 'ECONNREFUSED' || originalCode === 'EHOSTUNREACH' || originalCode === 'ENETUNREACH');
}

type PushOutcome = { readonly status: 'failed' | 'refused'; readonly dropSubscription: boolean };

/**
 * How a push failure ends (codes of `sendWebPush`). The subscription can never be delivered to: removed, push stops being offered.
 * The service or the instance's keys refuse it for good (wrong or rotated VAPID keys, contact, payload): refused, the day is spent and
 * Diagnostica shows the code. Any other answer, or no request reaching the service: failed, tried again after the configured wait.
 */
const PUSH_OUTCOMES: Readonly<Record<string, PushOutcome>> = {
  HTTP_404: { status: 'failed', dropSubscription: true },
  HTTP_410: { status: 'failed', dropSubscription: true },
  PUSH_ENDPOINT_NOT_ALLOWED: { status: 'failed', dropSubscription: true },
  PUSH_INVALID_SUBSCRIPTION: { status: 'failed', dropSubscription: true },
  HTTP_400: { status: 'refused', dropSubscription: false },
  HTTP_401: { status: 'refused', dropSubscription: false },
  HTTP_403: { status: 'refused', dropSubscription: false },
  HTTP_413: { status: 'refused', dropSubscription: false },
  PUSH_INVALID_CONFIGURATION: { status: 'refused', dropSubscription: false },
  PUSH_REDIRECTED: { status: 'failed', dropSubscription: false },
  PUSH_UNREACHABLE: { status: 'failed', dropSubscription: false },
  PUSH_UNAVAILABLE: { status: 'failed', dropSubscription: false },
};

/** The outcome of a failed push, or null when the push service may have taken it (a timeout, a connection cut after the request). */
function pushOutcome(code: string): PushOutcome | null {
  if (Object.hasOwn(PUSH_OUTCOMES, code)) return PUSH_OUTCOMES[code]!;
  return code.startsWith('HTTP_') ? { status: 'failed', dropSubscription: false } : null;
}

/** A transport code as Diagnostica stores it: upper case letters, digits and underscores only. */
function storedCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 64) || 'UNKNOWN';
}

/**
 * Evaluates one learner's reminder and hands it to the chosen channel when the rule allows it. The first evaluation is a short
 * transaction outside any worker slot that claims nothing; only when a reminder is due does the job wait for a slot (`inSlot`), and
 * there the reminder is evaluated again and claimed with the facts of that moment. A worker stopping while waiting leaves nothing
 * claimed, and a reminder turned off meanwhile is not sent. A check with nothing to send leaves no execution row. The address never
 * reaches a log: a failed handover reports only the transport's error code. A certain failure frees the day's slot, tried again after
 * `retryAfterFailureMinutes`; a refusal for good spends the day; an unknown outcome keeps the reminder spent, delivered at most once.
 */
export async function processReviewReminder(
  database: DatabaseConnection,
  now: () => Date,
  accountId: string,
  limits: ReminderLimits,
  inSlot: (delivery: () => Promise<void>) => Promise<void>,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const services = workerReminderServices(environment);
  if (!(await checkReminder(database.pool, { accountId, now: now(), services, limits })).send) return;
  await inSlot(async () => {
    const { claimed } = await claimReminder(database.pool, { accountId, now: now(), services, limits });
    if (!claimed) return;
    try {
      if (claimed.channel === 'push') await sendReminderPush(claimed, environment);
      else await sendReminderEmail(claimed.email, environment, claimed.returnPlan);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown';
      const outcome = claimed.channel === 'push' ? pushOutcome(code) : certainlyNotDelivered(error) ? { status: 'failed' as const, dropSubscription: false } : null;
      if (outcome) await finishReminderDelivery(database.pool, { deliveryId: claimed.deliveryId, outcome: outcome.status, failureCode: storedCode(code), now: now() });
      if (outcome?.dropSubscription && claimed.push) await dropPushSubscription(database.pool, { accountId, endpoint: claimed.push.endpoint, now: now() });
      throw new Error(`Review reminder delivery failed with code: ${code}`);
    }
    await finishReminderDelivery(database.pool, { deliveryId: claimed.deliveryId, outcome: 'sent', now: now() });
  });
}
