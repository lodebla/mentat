import { createTransport, type Transporter } from 'nodemailer';
import type { PgBoss } from 'pg-boss';
import { reminderMessage, type ReminderLimits } from '@mentat/engine';
import { claimReminder, finishReminderDelivery, isAllowedPushEndpoint, listReminderAccounts, pushConfiguration, reviewReminderQueue, type ClaimedReminder, type DatabaseConnection, type ReminderServices } from '@mentat/db';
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

async function sendReminderEmail(to: string, environment: NodeJS.ProcessEnv): Promise<void> {
  const smtp = smtpConfiguration(environment);
  if (!smtp) throw new Error('Email delivery is not configured.');
  if (transport?.url !== smtp.url) transport = { url: smtp.url, transporter: createTransport(smtp.url) };
  // The «se… allora» plan joins the message once the learner can save it (V10).
  const message = reminderMessage({ returnPlan: null, appUrl: environment.MENTAT_PUBLIC_URL?.trim() || null });
  await transport.transporter.sendMail({ from: smtp.from, to, subject: message.subject, text: message.text });
}

/** Asks for one evaluation of every learner who set a reminder preference; each runs as its own background job. */
export async function scheduleReviewReminders(database: DatabaseConnection, boss: PgBoss): Promise<void> {
  for (const accountId of await listReminderAccounts(database.pool)) {
    await boss.send(reviewReminderQueue, { accountId } satisfies ReviewReminderJob, { retryLimit: 3, retryDelay: 60, expireInSeconds: 300 });
  }
}

/**
 * Evaluates one learner's reminder and hands it to the chosen channel when the rule allows it. The address never reaches a log: a
 * failed handover reports only the transport's error code, frees the day's slot and lets the job retry.
 */
export async function processReviewReminder(
  database: DatabaseConnection,
  now: () => Date,
  accountId: string,
  limits: ReminderLimits,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const { claimed } = await claimReminder(database.pool, { accountId, now: now(), services: workerReminderServices(environment), limits });
  if (!claimed) return;
  try {
    if (claimed.channel === 'push') await sendReminderPush(claimed, environment);
    else await sendReminderEmail(claimed.email, environment);
  } catch (error) {
    await finishReminderDelivery(database.pool, { deliveryId: claimed.deliveryId, sent: false, now: now() });
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown';
    throw new Error(`Review reminder delivery failed with code: ${code}`);
  }
  await finishReminderDelivery(database.pool, { deliveryId: claimed.deliveryId, sent: true, now: now() });
}
