'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AdminDiagnostics, PushConfiguration, ReminderChannel, ReminderPreferencesView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';

export const channelLabels: Record<ReminderChannel, string> = { email: 'Email', push: 'Notifica push' };

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function pushSupported(): boolean {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/** The VAPID public key (base64url) as the bytes `PushManager.subscribe` expects. */
function applicationServerKey(publicKey: string): Uint8Array<ArrayBuffer> {
  const base64 = publicKey.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(publicKey.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

/**
 * V08, push on this browser: the permission is asked only when the learner chooses to, a refused or dismissed permission is stated and
 * never stores a subscription, and removing it disables the push channel without falling back to email.
 */
function PushChannelControl({ client, push, onChange }: {
  client: MentatClient;
  push: ReminderPreferencesView['push'];
  onChange: () => Promise<void>;
}) {
  const [configuration, setConfiguration] = useState<PushConfiguration | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    client.getPushConfiguration()
      .then((value) => { if (active) setConfiguration(value); })
      .catch(() => { if (active) setConfiguration({ available: false, publicKey: null }); });
    return () => { active = false; };
  }, [client]);

  async function record(permission: NotificationPermission, subscription: PushSubscriptionJSON | null) {
    const keys = subscription?.keys;
    await client.setPushSubscription({
      commandId: newCommandId(),
      permission,
      subscription: subscription?.endpoint && keys?.p256dh && keys.auth ? { endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } : null,
    });
    await onChange();
  }

  async function enable() {
    if (!configuration?.publicKey) return;
    setBusy(true);
    setMessage('');
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        await record(permission, null);
        setMessage(permission === 'denied' ? 'Permesso negato: nessuna notifica push.' : 'Permesso non concesso: nessuna notifica push.');
        return;
      }
      let subscription: PushSubscription;
      try {
        const registration = await navigator.serviceWorker.register('/push-worker.js');
        await navigator.serviceWorker.ready;
        subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(configuration.publicKey) });
      } catch {
        await record('granted', null);
        setMessage('Il browser non è riuscito ad attivare le notifiche push.');
        return;
      }
      await record('granted', subscription.toJSON());
      setMessage('Notifiche push attive su questo browser.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare le notifiche push.');
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setMessage('');
    try {
      const registration = await navigator.serviceWorker.getRegistration('/push-worker.js');
      await (await registration?.pushManager.getSubscription())?.unsubscribe();
      await record(Notification.permission, null);
      setMessage('Notifiche push disattivate.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile disattivare le notifiche push.');
    } finally {
      setBusy(false);
    }
  }

  if (!configuration) return null;
  return (
    <div role="group" aria-label="Notifiche push">
      {!configuration.available && <p>Notifiche push non configurate in questa istanza.</p>}
      {configuration.available && !pushSupported() && <p>Questo browser non supporta le notifiche push.</p>}
      {configuration.available && pushSupported() && (push.subscribed ? (
        <>
          <p>Notifiche push attive per il tuo account.</p>
          <button type="button" data-testid="reminder-push-disable" disabled={busy} onClick={() => void disable()}>Disattiva le notifiche push</button>
        </>
      ) : (
        <>
          {push.permission === 'denied' && <p>Hai negato il permesso delle notifiche: puoi concederlo dalle impostazioni del browser.</p>}
          <button type="button" data-testid="reminder-push-enable" disabled={busy} onClick={() => void enable()}>Attiva le notifiche push</button>
        </>
      ))}
      <p role="status">{message}</p>
    </div>
  );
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
      <PushChannelControl client={client} push={preferences.push} onChange={async () => adopt(await client.getReminderPreferences())} />
      <form onSubmit={(event) => void save(event)}>
        <label>
          <input type="checkbox" data-testid="reminder-enabled" checked={enabled} disabled={busy || (available.length === 0 && !enabled)} onChange={(event) => setEnabled(event.target.checked)} />
          Ricordamelo alle
        </label>
        <label htmlFor="reminder-time">Ora del promemoria</label>
        <input id="reminder-time" data-testid="reminder-time" type="time" value={localTime} required disabled={busy || !enabled} onChange={(event) => setLocalTime(event.target.value)} />
        <fieldset disabled={busy || !enabled}>
          <legend>Canale</legend>
          {(['email', 'push'] as const).map((option) => (
            <label key={option}>
              <input type="radio" data-testid={`reminder-channel-${option}`} name="reminder-channel" value={option} checked={channel === option} disabled={!available.includes(option)}
                onChange={() => setChannel(option)} />
              {channelLabels[option]}{available.includes(option) ? '' : ' (non disponibile)'}
            </label>
          ))}
        </fieldset>
        <button type="submit" data-testid="reminder-save" disabled={busy || (enabled && (!channel || !available.includes(channel)))}>Salva il promemoria</button>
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
