import type { ReminderServices } from '@mentat/db';
import type { ReminderLimits } from '@mentat/engine';
import { readLimits } from '../../../../packages/instance/src/limits';
import type { AuthConfiguration } from './config';

/** The reminder services this instance offers: email with SMTP configured; push is not configurable yet (V08). */
export function reminderServices(auth: AuthConfiguration): ReminderServices {
  return { email: auth.emailEnabled, push: false };
}

export function reminderLimits(): ReminderLimits {
  return readLimits().reminders;
}

/** Diagnostica: why each reminder channel is off, in words for the administrator; null when it works. */
export function reminderDiagnostics(auth: AuthConfiguration): { email: { available: boolean; reason: string | null }; push: { available: boolean; reason: string | null } } {
  return {
    email: auth.emailEnabled
      ? { available: true, reason: null }
      : { available: false, reason: 'Email non configurata (MENTAT_SMTP_URL e MENTAT_SMTP_FROM): i promemoria via email sono disattivati, lo studio resta disponibile.' },
    push: { available: false, reason: 'Notifiche push non configurate in questa istanza: i promemoria push sono disattivati.' },
  };
}
