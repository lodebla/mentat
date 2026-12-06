'use client';

import { createContext, useEffect, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Card, Field } from './ui';
import { Feedback, failed, ok, type Notice } from './settings-kit';

/** The browser's IANA zone, or null when it does not say one. */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** TZ: how long the page's first plan reading waits for the browser's zone to be saved before it loads anyway. */
export const BROWSER_TIME_ZONE_WAIT_MS = 2_000;

/**
 * TZ: settles once the browser's zone was sent to an account that had none (saved only while none is set, so never over the learner's
 * choice), or after `BROWSER_TIME_ZONE_WAIT_MS`; a failure or a refusal settles it too, and the next page load sends it again. Whatever
 * reads the plan when the page loads waits for it, so the account's first plan is dated in the learner's zone, not in UTC, and a slow or
 * failed request never keeps the plan from loading. Already settled when the account has a zone, and on the server.
 */
export function saveBrowserTimeZone(): Promise<void> {
  const timeZone = browserTimeZone();
  if (!timeZone) return Promise.resolve();
  const sent = new MentatClient().setTimeZone({ timeZone, onlyIfUnset: true }).then(() => undefined, () => undefined);
  // A plain Promise: browsers before Safari 17.4, Chrome 119 and Firefox 121 have no `Promise.withResolvers`.
  const deadline = new Promise<void>((resolve) => { setTimeout(resolve, BROWSER_TIME_ZONE_WAIT_MS); });
  return Promise.race([sent, deadline]);
}

export const BrowserTimeZoneSaved = createContext<Promise<void>>(Promise.resolve());

/** The zones the browser knows, with the saved and the chosen one even when its list spells them otherwise (an alias, an older browser). */
function zoneOptions(current: readonly string[]): string[] {
  let zones: string[];
  try {
    zones = Intl.supportedValuesOf('timeZone');
  } catch {
    zones = [];
  }
  const all = new Set([...zones, 'UTC', ...current]);
  return [...all].sort((a, b) => a.localeCompare(b));
}

/**
 * TZ: the account's time zone in the profile, the one the review plan day and the reminders count in. Set from the browser at first
 * access; the learner can change it, and the new zone counts from the next day.
 */
export function TimeZoneSettings({ client }: { client: MentatClient }) {
  const [saved, setSaved] = useState<string | null | undefined>(undefined);
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let active = true;
    client.getTimeZone()
      .then(({ timeZone }) => {
        if (!active) return;
        setSaved(timeZone);
        setChoice(timeZone ?? browserTimeZone() ?? 'UTC');
      })
      .catch(() => { if (active) setNotice(failed('Il fuso orario non è disponibile.')); });
    return () => { active = false; };
  }, [client]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const { timeZone } = await client.setTimeZone({ timeZone: choice });
      setSaved(timeZone);
      setChoice(timeZone ?? choice);
      setNotice(ok(`Fuso orario salvato: ${timeZone}. Il piano di oggi resta com’è; il nuovo fuso vale dal giorno dopo.`));
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError && error.status === 400
        ? 'Fuso orario non riconosciuto: scegline uno dall’elenco.'
        : 'Impossibile salvare il fuso orario.'));
    } finally {
      setBusy(false);
    }
  }

  const description = 'Il giorno del piano delle review e l’ora dei promemoria seguono questo fuso.';
  if (saved === undefined) {
    return (
      <Card title="Fuso orario" label="Fuso orario" description={description}>
        {notice ? <Feedback notice={notice} /> : <p role="status" className="muted">Caricamento…</p>}
      </Card>
    );
  }
  return (
    <Card title="Fuso orario" label="Fuso orario" description={description}>
      <form className="settings-form" onSubmit={(event) => void save(event)}>
        <Field id="account-time-zone" label="Fuso orario"
          hint={saved ? `Attuale: ${saved}.` : 'Nessun fuso salvato: il piano conta i giorni in UTC.'}>
          <select id="account-time-zone" data-testid="time-zone-select" value={choice} disabled={busy} onChange={(event) => setChoice(event.target.value)}>
            {zoneOptions(saved ? [saved, choice] : [choice]).map((zone) => <option key={zone} value={zone}>{zone}</option>)}
          </select>
        </Field>
        <div className="actions">
          <button type="submit" data-testid="time-zone-save" disabled={busy || choice === saved} aria-busy={busy}>Salva il fuso orario</button>
        </div>
        <Feedback notice={notice} testId="time-zone-feedback" />
      </form>
    </Card>
  );
}
