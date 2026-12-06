'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AdminDiagnostics, PushConfiguration, ReminderChannel, ReminderPreferencesView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { Badge, Callout, Card } from './ui';
import { Icon } from './icons';
import { Feedback, failed, ok, type Notice } from './settings-kit';

export const channelLabels: Record<ReminderChannel, string> = { email: 'Email', push: 'Notifica push' };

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
  const [notice, setNotice] = useState<Notice | null>(null);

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
    setNotice(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        await record(permission, null);
        setNotice(ok(permission === 'denied' ? 'Permesso negato: nessuna notifica push.' : 'Permesso non concesso: nessuna notifica push.'));
        return;
      }
      let subscription: PushSubscription;
      try {
        const registration = await navigator.serviceWorker.register('/push-worker.js');
        await navigator.serviceWorker.ready;
        subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: applicationServerKey(configuration.publicKey) });
      } catch {
        await record('granted', null);
        setNotice(failed('Il browser non è riuscito ad attivare le notifiche push.'));
        return;
      }
      await record('granted', subscription.toJSON());
      setNotice(ok('Notifiche push attive su questo browser.'));
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Impossibile salvare le notifiche push.'));
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setNotice(null);
    try {
      const registration = await navigator.serviceWorker.getRegistration('/push-worker.js');
      await (await registration?.pushManager.getSubscription())?.unsubscribe();
      await record(Notification.permission, null);
      setNotice(ok('Notifiche push disattivate.'));
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Impossibile disattivare le notifiche push.'));
    } finally {
      setBusy(false);
    }
  }

  if (!configuration) return null;
  const usable = configuration.available && pushSupported();
  return (
    <div role="group" aria-label="Notifiche push" className="push-control">
      <div className="push-control-head">
        <span className="settings-row-icon"><Icon name="bell" /></span>
        <div className="row-main">
          <span className="row-title">Notifiche push su questo browser</span>
          {!configuration.available && <span className="row-meta">Notifiche push non configurate in questa istanza.</span>}
          {configuration.available && !pushSupported() && <span className="row-meta">Questo browser non supporta le notifiche push.</span>}
          {usable && push.subscribed && <span className="row-meta">Notifiche push attive per il tuo account.</span>}
          {usable && !push.subscribed && push.permission === 'denied' && (
            <span className="row-meta">Hai negato il permesso delle notifiche: puoi concederlo dalle impostazioni del browser.</span>
          )}
        </div>
        {usable && (push.subscribed
          ? <Badge tone="success" dot>Attive</Badge>
          : <Badge tone={push.permission === 'denied' ? 'warning' : 'neutral'}>{push.permission === 'denied' ? 'Permesso negato' : 'Non attive'}</Badge>)}
        {usable && (
          <div className="row-actions">
            {push.subscribed
              ? <button type="button" className="small" data-testid="reminder-push-disable" disabled={busy} aria-busy={busy} onClick={() => void disable()}>Disattiva le notifiche push</button>
              : <button type="button" className="small" data-testid="reminder-push-enable" disabled={busy} aria-busy={busy} onClick={() => void enable()}>Attiva le notifiche push</button>}
          </div>
        )}
      </div>
      <Feedback notice={notice} />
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
  const [notice, setNotice] = useState<Notice | null>(null);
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
      .catch(() => { if (active) setNotice(failed('Le preferenze del promemoria non sono disponibili.')); });
    return () => { active = false; };
  }, [client]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preferences) return;
    // TZ: the hour is in the account's time zone, the profile's; the reminder never sends a zone of its own.
    const input = { enabled, channel: enabled ? channel : preferences.channel, localTime: enabled ? localTime : preferences.localTime };
    // A retry of the same choice reuses its commandId, so a lost response never applies the choice twice.
    const key = JSON.stringify(input);
    const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
    pending.current = { key, commandId };
    setBusy(true);
    setNotice(null);
    try {
      await client.setReminderPreferences({ commandId, ...input });
      pending.current = null;
      const view = await client.getReminderPreferences();
      adopt(view);
      setNotice(ok(enabled ? `Promemoria attivo alle ${localTime} (${view.timeZone}) via ${channelLabels[channel ?? 'email'].toLowerCase()}.` : 'Promemoria disattivato.'));
    } catch (error) {
      pending.current = null;
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Impossibile salvare il promemoria.'));
    } finally {
      setBusy(false);
    }
  }

  const description = 'Facoltativo: al massimo una volta al giorno, solo con review in scadenza, sul canale che scegli. Riceverlo non conta come studio.';
  if (!preferences) {
    return (
      <Card title="Promemoria delle review" label="Promemoria delle review" description={description}>
        {notice ? <Feedback notice={notice} /> : <p role="status" className="muted">Caricamento…</p>}
      </Card>
    );
  }
  const available = preferences.availableChannels;
  const saved = preferences.enabled && preferences.channel
    ? <Badge tone="success" dot>Attivo alle {preferences.localTime} · {channelLabels[preferences.channel].toLowerCase()}</Badge>
    : <Badge>Disattivato</Badge>;
  return (
    <Card title="Promemoria delle review" label="Promemoria delle review" description={description} actions={saved}>
      {available.length === 0 && (
        <Callout tone="neutral">
          <p>Nessun canale disponibile: l’istanza non ha un servizio email o push configurato per il tuo account. Lo studio funziona comunque.</p>
        </Callout>
      )}
      {preferences.enabled && preferences.delivery.state === 'stopped_until_study' && (
        <Callout tone="warning"><p>I promemoria sono in pausa: ripartono dopo la tua prossima attività di studio.</p></Callout>
      )}
      <form className="settings-form reminder-form" onSubmit={(event) => void save(event)}>
        <div className="reminder-when">
          <label>
            <input type="checkbox" className="switch" data-testid="reminder-enabled" checked={enabled} disabled={busy || (available.length === 0 && !enabled)}
              onChange={(event) => setEnabled(event.target.checked)} />
            Ricordamelo alle
          </label>
          <label htmlFor="reminder-time" className="visually-hidden">Ora del promemoria</label>
          <input id="reminder-time" data-testid="reminder-time" type="time" value={localTime} required disabled={busy || !enabled} onChange={(event) => setLocalTime(event.target.value)} />
        </div>
        <p className="field-hint" data-testid="reminder-time-zone">L’ora segue il fuso orario del profilo: {preferences.timeZone}.</p>
        <fieldset className="choice-group" disabled={busy || !enabled}>
          <legend>Canale</legend>
          {(['email', 'push'] as const).map((option) => (
            <label key={option} className="choice-option">
              <input type="radio" data-testid={`reminder-channel-${option}`} name="reminder-channel" value={option} checked={channel === option} disabled={!available.includes(option)}
                onChange={() => setChannel(option)} />
              {channelLabels[option]}{available.includes(option) ? '' : ' (non disponibile)'}
            </label>
          ))}
        </fieldset>
        <div className="actions">
          <button type="submit" data-testid="reminder-save" disabled={busy || (enabled && (!channel || !available.includes(channel)))} aria-busy={busy}>Salva il promemoria</button>
        </div>
        <Feedback notice={notice} />
      </form>
      <PushChannelControl client={client} push={preferences.push} onChange={async () => adopt(await client.getReminderPreferences())} />
    </Card>
  );
}

/** V06 Diagnostica for the administrator: whether the optional reminder services work, and why not. No learner data. */
export function ReminderDiagnosticsPanel({ client }: { client: MentatClient }) {
  const [diagnostics, setDiagnostics] = useState<AdminDiagnostics | null>(null);
  const [failedToLoad, setFailedToLoad] = useState(false);
  useEffect(() => {
    let active = true;
    client.getAdminDiagnostics()
      .then((value) => { if (active) setDiagnostics(value); })
      .catch(() => { if (active) setFailedToLoad(true); });
    return () => { active = false; };
  }, [client]);
  const services = diagnostics ? [
    { key: 'email', label: 'Promemoria via email', state: diagnostics.reminders.email },
    { key: 'push', label: 'Promemoria push', state: diagnostics.reminders.push },
  ] : [];
  return (
    <section aria-labelledby="diagnostics-title" className="reminder-diagnostics">
      <h2 id="diagnostics-title">Diagnostica</h2>
      {failedToLoad && <p role="alert">La diagnostica non è disponibile.</p>}
      {!diagnostics && !failedToLoad && <p className="muted">Caricamento della diagnostica…</p>}
      {diagnostics && (
        <ul className="list-rows">
          {services.map(({ key, label, state }) => (
            <li key={key}>
              <span className="status-dot" data-status={state.available ? 'ready' : 'failed'} aria-hidden="true" />
              <span className="row-main">{label}: {state.available ? 'attivi' : `disattivati. ${state.reason ?? ''}`}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
