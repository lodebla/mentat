'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AdminDiagnostics, ReminderChannel, ReminderPreferencesView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';

const channelLabels: Record<ReminderChannel, string> = { email: 'Email', push: 'Notifica push' };

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * V06, «Promemoria delle review»: off by default; the learner opts in explicitly, chooses the hour and one available channel, and can
 * turn it off. The hour is read in the learner's time zone (the browser's, UTC when unknown). Never a count, score or streak.
 */
export function ReminderSettings({ client }: { client: MentatClient }) {
  const [preferences, setPreferences] = useState<ReminderPreferencesView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [channel, setChannel] = useState<ReminderChannel | null>(null);
  const [localTime, setLocalTime] = useState('09:00');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef<{ readonly key: string; readonly commandId: string } | null>(null);

  function adopt(view: ReminderPreferencesView) {
    setPreferences(view);
    setEnabled(view.enabled);
    setChannel(view.channel ?? view.availableChannels[0] ?? null);
    setLocalTime(view.localTime ?? '09:00');
  }

  useEffect(() => {
    let active = true;
    client.getReminderPreferences()
      .then((view) => { if (active) adopt(view); })
      .catch(() => { if (active) setMessage('Le preferenze del promemoria non sono disponibili.'); });
    return () => { active = false; };
  }, [client]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preferences) return;
    const timeZone = enabled ? browserTimeZone() : preferences.timeZone;
    const input = { enabled, channel: enabled ? channel : preferences.channel, localTime: enabled ? localTime : preferences.localTime, timeZone };
    // A retry of the same choice reuses its commandId, so a lost response never applies the choice twice.
    const key = JSON.stringify(input);
    const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
    pending.current = { key, commandId };
    setBusy(true);
    setMessage('');
    try {
      await client.setReminderPreferences({ commandId, ...input });
      pending.current = null;
      adopt(await client.getReminderPreferences());
      setMessage(enabled ? `Promemoria attivo alle ${localTime} (${timeZone}) via ${channelLabels[channel ?? 'email'].toLowerCase()}.` : 'Promemoria disattivato.');
    } catch (error) {
      pending.current = null;
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare il promemoria.');
    } finally {
      setBusy(false);
    }
  }

  if (!preferences) return <section aria-label="Promemoria delle review"><h2>Promemoria delle review</h2><p role="status">{message || 'Caricamento…'}</p></section>;
  const available = preferences.availableChannels;
  return (
    <section aria-label="Promemoria delle review">
      <h2>Promemoria delle review</h2>
      <p>Facoltativo: arriva al massimo una volta al giorno, solo se ci sono review in scadenza, sul solo canale che scegli. Riceverlo non conta come studio.</p>
      {available.length === 0 && (
        <p>Nessun canale disponibile: l’istanza non ha un servizio email o push configurato per il tuo account. Lo studio funziona comunque.</p>
      )}
      <form onSubmit={(event) => void save(event)}>
        <label>
          <input type="checkbox" checked={enabled} disabled={busy || (available.length === 0 && !enabled)} onChange={(event) => setEnabled(event.target.checked)} />
          Ricordamelo alle
        </label>
        <label htmlFor="reminder-time">Ora del promemoria</label>
        <input id="reminder-time" type="time" value={localTime} required disabled={busy || !enabled} onChange={(event) => setLocalTime(event.target.value)} />
        <fieldset disabled={busy || !enabled}>
          <legend>Canale</legend>
          {(['email', 'push'] as const).map((option) => (
            <label key={option}>
              <input type="radio" name="reminder-channel" value={option} checked={channel === option} disabled={!available.includes(option)}
                onChange={() => setChannel(option)} />
              {channelLabels[option]}{available.includes(option) ? '' : ' (non disponibile)'}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={busy || (enabled && (!channel || !available.includes(channel)))}>Salva il promemoria</button>
      </form>
      {preferences.enabled && preferences.delivery.state === 'stopped_until_study' && (
        <p>I promemoria sono in pausa: ripartono dopo la tua prossima attività di studio.</p>
      )}
      <p role="status">{message}</p>
    </section>
  );
}

/** V06 Diagnostica for the administrator: whether the optional reminder services work, and why not. No learner data. */
export function ReminderDiagnosticsPanel({ client }: { client: MentatClient }) {
  const [diagnostics, setDiagnostics] = useState<AdminDiagnostics | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    client.getAdminDiagnostics()
      .then((value) => { if (active) setDiagnostics(value); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [client]);
  return (
    <section aria-labelledby="diagnostics-title">
      <h2 id="diagnostics-title">Diagnostica</h2>
      {failed && <p role="alert">La diagnostica non è disponibile.</p>}
      {diagnostics && (
        <ul>
          <li>Promemoria via email: {diagnostics.reminders.email.available ? 'attivi' : `disattivati. ${diagnostics.reminders.email.reason ?? ''}`}</li>
          <li>Promemoria push: {diagnostics.reminders.push.available ? 'attivi' : `disattivati. ${diagnostics.reminders.push.reason ?? ''}`}</li>
        </ul>
      )}
    </section>
  );
}
