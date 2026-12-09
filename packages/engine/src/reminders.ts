/**
 * When a review reminder may be sent (Review spec, «Promemoria»; decision Q10). Pure: the
 * caller supplies the facts and the current instant, and delivers on the returned channel.
 * Receiving a reminder is never study activity.
 */

export type ReminderChannel = 'email' | 'push';

export interface ReminderLimits {
  readonly maxPerDay: number;
  /** Sends without any study activity in between after which reminders stop. */
  readonly stopAfterUnanswered: number;
  /** Minutes to wait after a handover that certainly failed before trying the channel again. */
  readonly retryAfterFailureMinutes: number;
}

export const DEFAULT_REMINDER_LIMITS: ReminderLimits = { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 15 };

export interface ReminderInput {
  readonly accountActive: boolean;
  readonly optedIn: boolean;
  /** The single channel the learner chose. */
  readonly channel: ReminderChannel | undefined;
  /** Channels usable for this account now: instance service configured, address or subscription present. */
  readonly availableChannels: Readonly<Record<ReminderChannel, boolean>>;
  /** Local time chosen by the learner, `HH:MM`. */
  readonly localTime: string;
  /** IANA time zone of the learner. */
  readonly timeZone: string;
  /** Reviews whose memory deadline has passed at `now`. */
  readonly dueReviewCount: number;
  /** Instants of the reminders the channel confirmed, any order. */
  readonly sentAt: readonly Date[];
  /**
   * Instants of the reminders handed to the channel whose outcome is unknown, or that the channel refused for a reason a retry the same
   * day cannot fix: they spend the day's slot, never count as unanswered.
   */
  readonly inFlightAt: readonly Date[];
  /** The latest handover that certainly failed, if any. */
  readonly lastFailedAt: Date | undefined;
  /** Last effective study activity (an answer or a didactic interaction), not a login or page load. */
  readonly lastStudyActivityAt: Date | undefined;
}

export type ReminderDecision =
  | { readonly send: true; readonly channel: ReminderChannel; readonly localDate: string }
  | {
      readonly send: false;
      readonly reason:
        | 'account_inactive'
        | 'not_opted_in'
        | 'no_channel'
        | 'channel_unavailable'
        | 'before_chosen_time'
        | 'nothing_due'
        | 'already_sent_today'
        | 'stopped_until_study'
        | 'retry_later';
    };

/** The local date and minute of `instant`. A zone this runtime does not know (TZ: stored when Postgres knew it) counts as UTC. */
function localClock(instant: Date, timeZone: string): { date: string; minutes: number } {
  const format = (zone: string) => new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = format(timeZone);
  } catch {
    formatter = format('UTC');
  }
  const parts = formatter.formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? '';
  return { date: `${part('year')}-${part('month')}-${part('day')}`, minutes: Number(part('hour')) * 60 + Number(part('minute')) };
}

export function decideReminder(input: ReminderInput, now: Date, limits: ReminderLimits = DEFAULT_REMINDER_LIMITS): ReminderDecision {
  const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(input.localTime);
  if (!time) throw new RangeError('localTime must be HH:MM.');
  if (!input.accountActive) return { send: false, reason: 'account_inactive' };
  if (!input.optedIn) return { send: false, reason: 'not_opted_in' };
  if (!input.channel) return { send: false, reason: 'no_channel' };
  // Never falls back to the other channel: the learner chose one.
  if (!input.availableChannels[input.channel]) return { send: false, reason: 'channel_unavailable' };

  const unanswered = input.sentAt.filter((sent) => !input.lastStudyActivityAt || sent.getTime() > input.lastStudyActivityAt.getTime()).length;
  if (unanswered >= limits.stopAfterUnanswered) return { send: false, reason: 'stopped_until_study' };

  const local = localClock(now, input.timeZone);
  if (local.minutes < Number(time[1]) * 60 + Number(time[2])) return { send: false, reason: 'before_chosen_time' };
  const sentToday = [...input.sentAt, ...input.inFlightAt].filter((sent) => localClock(sent, input.timeZone).date === local.date).length;
  if (sentToday >= limits.maxPerDay) return { send: false, reason: 'already_sent_today' };
  if (input.lastFailedAt && now.getTime() - input.lastFailedAt.getTime() < limits.retryAfterFailureMinutes * 60_000) return { send: false, reason: 'retry_later' };
  if (input.dueReviewCount <= 0) return { send: false, reason: 'nothing_due' };
  return { send: true, channel: input.channel, localDate: local.date };
}

/** V10: the learner's plan is the completion of «Quando ___, faccio il ripasso»; this is the whole sentence, as reminders and «Oggi» show it. */
export function returnPlanSentence(text: string): string {
  return `Quando ${text}, faccio il ripasso`;
}

export interface ReminderMessageInput {
  /** The learner's «se… allora» plan as a whole sentence (`returnPlanSentence`), repeated verbatim when saved; null otherwise. */
  readonly returnPlan: string | null;
  /** Where the instance is reachable, when configured. */
  readonly appUrl: string | null;
}

/**
 * The words of a review reminder, the same on every channel: an invitation, the learner's own plan when there is one, and the way to
 * change it. Never points, streaks, the number of reviews or a backlog.
 */
export function reminderMessage(input: ReminderMessageInput): { readonly subject: string; readonly text: string } {
  const lines = ['Ci sono dei ripassi pronti per te su Mentat: bastano pochi minuti.'];
  if (input.returnPlan) lines.push('', `Il tuo piano: ${input.returnPlan}`);
  if (input.appUrl) lines.push('', `Apri Mentat: ${input.appUrl}`);
  lines.push('', "Hai scelto tu questo promemoria: puoi cambiarne l'ora o disattivarlo dalle impostazioni dell'account.");
  return { subject: 'I tuoi ripassi su Mentat', text: `${lines.join('\n')}\n` };
}
