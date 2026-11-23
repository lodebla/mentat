import { createTransport, type Transporter } from 'nodemailer';
import type { PgBoss } from 'pg-boss';
import { reminderMessage, type ReminderLimits } from '@mentat/engine';
import { claimReminder, dropExpiredPushSubscription, finishReminderDelivery, isAllowedPushEndpoint, listReminderAccounts, pushConfiguration, recordOptedOutReminderChecks, reviewReminderQueue, type ClaimedReminder, type DatabaseConnection, type ReminderServices } from '@mentat/db';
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
  if (!isAllowedPushEndpoint(claimed.push.endpoint, configuration)) throw Object.assign(new Error('Push endpoint not allowed.'), { code: 'PUSH_ENDPOINT_NOT_ALLOWED' });
  const appUrl = environment.MENTAT_PUBLIC_URL?.trim() || null;
  const message = reminderMessage({ returnPlan: null, appUrl });
  await sendWebPush(claimed.push, JSON.stringify({ title: message.subject, body: message.text, url: appUrl }), configuration);
}

let transport: { readonly url: string; readonly transporter: Transporter } | null = null;

/**
 * An unreachable or silent server must not hold a worker slot for nodemailer's defaults (2 minutes to connect, 30 seconds to greet):
 * connecting and greeting give up within seconds. A server that took the message keeps the 10 minutes RFC 5321 allows it to
 * acknowledge, so a slow filter still ends in a confirmed delivery.
 */
const SMTP_TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10 * 60_000 } as const;

export async function sendReminderEmail(to: string, environment: NodeJS.ProcessEnv): Promise<void> {
  const smtp = smtpConfiguration(environment);
  if (!smtp) throw new Error('Email delivery is not configured.');
  if (transport?.url !== smtp.url) transport = { url: smtp.url, transporter: createTransport({ url: smtp.url, ...SMTP_TIMEOUTS }) };
  // The «se… allora» plan joins the message once the learner can save it (V10).
  const message = reminderMessage({ returnPlan: null, appUrl: environment.MENTAT_PUBLIC_URL?.trim() || null });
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

/** Push codes that mean the notification was never handed over (see `sendWebPush`); a timeout or a reset stays uncertain. */
const PUSH_NOT_HANDED_OVER: Readonly<Record<string, true>> = { PUSH_UNAVAILABLE: true, PUSH_ENDPOINT_NOT_ALLOWED: true, PUSH_UNREACHABLE: true };

/** True when the push service answered without accepting the notification, or no request reached it. */
function pushCertainlyNotDelivered(code: string): boolean {
  return code.startsWith('HTTP_') || Object.hasOwn(PUSH_NOT_HANDED_OVER, code);
}

/**
 * Evaluates one learner's reminder and hands it to the chosen channel when the rule allows it. The evaluation is a short transaction
 * outside any worker slot; only a delivery runs in `inSlot`, so a check with nothing to send leaves no execution row. The address never
 * reaches a log: a failed handover reports only the transport's error code. A certain failure frees the day's slot, tried again after
 * `retryAfterFailureMinutes`; an unknown outcome keeps the reminder spent, so it is delivered at most once.
 */
export async function processReviewReminder(
  database: DatabaseConnection,
  now: () => Date,
  accountId: string,
  limits: ReminderLimits,
  inSlot: (delivery: () => Promise<void>) => Promise<void>,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const { claimed } = await claimReminder(database.pool, { accountId, now: now(), services: workerReminderServices(environment), limits });
  if (!claimed) return;
  await inSlot(async () => {
    try {
      if (claimed.channel === 'push') await sendReminderPush(claimed, environment);
      else await sendReminderEmail(claimed.email, environment);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown';
      const certain = claimed.channel === 'push' ? pushCertainlyNotDelivered(code) : certainlyNotDelivered(error);
      if (certain) await finishReminderDelivery(database.pool, { deliveryId: claimed.deliveryId, sent: false, now: now() });
      if (claimed.push && (code === 'HTTP_404' || code === 'HTTP_410')) {
        await dropExpiredPushSubscription(database.pool, { accountId, endpoint: claimed.push.endpoint, now: now() });
      }
      throw new Error(`Review reminder delivery failed with code: ${code}`);
    }
    await finishReminderDelivery(database.pool, { deliveryId: claimed.deliveryId, sent: true, now: now() });
  });
}
