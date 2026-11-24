import type { Pool } from 'pg';
import { pushConfiguration, pushConfigurationProblem, recentReminderRefusals, type ReminderServices } from '@mentat/db';
import type { ReminderLimits } from '@mentat/engine';
import { readLimits } from '../../../../packages/instance/src/limits';
import type { AuthConfiguration } from './config';

/** The reminder services this instance offers: email with SMTP configured, push with the VAPID keys of the instance (V08). */
export function reminderServices(auth: AuthConfiguration): ReminderServices {
  return { email: auth.emailEnabled, push: pushConfiguration() !== null };
}

export function reminderLimits(): ReminderLimits {
  return readLimits().reminders;
}

const PUSH_PROBLEMS = {
  not_configured: 'Notifiche push non configurate (MENTAT_PUSH_VAPID_PUBLIC_KEY, MENTAT_PUSH_VAPID_PRIVATE_KEY e MENTAT_PUSH_SUBJECT): i promemoria push sono disattivati, lo studio resta disponibile.',
  invalid_keys: 'Chiavi VAPID non valide: MENTAT_PUSH_VAPID_PUBLIC_KEY e MENTAT_PUSH_VAPID_PRIVATE_KEY devono essere una coppia P-256 in base64url (65 e 32 byte). I promemoria push sono disattivati, lo studio resta disponibile.',
  invalid_subject: 'MENTAT_PUSH_SUBJECT deve essere un contatto mailto: o https: dell’operatore. I promemoria push sono disattivati, lo studio resta disponibile.',
} as const;

/**
 * Diagnostica: why each reminder channel is off, in words for the administrator; null when it works. Push also reports the deliveries
 * the push services refused for good in the last 24 hours, by code only, never a learner or an endpoint.
 */
export async function reminderDiagnostics(auth: AuthConfiguration, pool: Pool, now: Date): Promise<{
  email: { available: boolean; reason: string | null };
  push: { available: boolean; reason: string | null };
}> {
  const problem = pushConfigurationProblem();
  let push: { available: boolean; reason: string | null } = problem ? { available: false, reason: PUSH_PROBLEMS[problem] } : { available: true, reason: null };
  if (!problem) {
    const refusals = await recentReminderRefusals(pool, { channel: 'push', since: new Date(now.getTime() - 24 * 3_600_000) });
    if (refusals.count > 0) {
      push = {
        available: true,
        reason: `Nelle ultime 24 ore i servizi push hanno rifiutato ${refusals.count} promemoria (${refusals.codes.join(', ')}); per quei learner non si riprova fino al giorno dopo. `
          + 'Con 401 o 403 controllare che le chiavi VAPID siano quelle con cui i browser si sono iscritti e MENTAT_PUSH_SUBJECT; i learner possono riattivare le notifiche push da «Account».',
      };
    }
  }
  return {
    email: auth.emailEnabled
      ? { available: true, reason: null }
      : { available: false, reason: 'Email non configurata (MENTAT_SMTP_URL e MENTAT_SMTP_FROM): i promemoria via email sono disattivati, lo studio resta disponibile.' },
    push,
  };
}
