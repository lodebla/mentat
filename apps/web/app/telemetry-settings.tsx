'use client';

import { useState, type FormEvent } from 'react';
import type { SaveTelemetryPreferencesRequest, TelemetryPreferences } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';

interface TelemetrySettingsProps {
  readonly initial: TelemetryPreferences;
  readonly required?: boolean;
  readonly onSaved?: (preferences: TelemetryPreferences) => void;
}

export function TelemetrySettings({ initial, required = false, onSaved }: TelemetrySettingsProps) {
  const [client] = useState(() => new MentatClient());
  const [preferences, setPreferences] = useState(initial);
  const [birthYear, setBirthYear] = useState('');
  const [diagnostics, setDiagnostics] = useState(initial.choices.account.diagnostics ?? true);
  const [quality, setQuality] = useState(initial.choices.account.quality ?? true);
  const [content, setContent] = useState(initial.choices.account.content ?? false);
  const [instanceDiagnostics, setInstanceDiagnostics] = useState(initial.choices.instance?.diagnostics ?? true);
  const [instanceQuality, setInstanceQuality] = useState(initial.choices.instance?.quality ?? true);
  const [instanceContent, setInstanceContent] = useState(initial.choices.instance?.content ?? false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const selectedYear = Number(birthYear);
  const selectedYearIsMinor = preferences.birthYearRequired && birthYear.length === 4
    ? new Date().getUTCFullYear() <= selectedYear + 18
    : preferences.isMinor;
  const restricted = selectedYearIsMinor || preferences.isTestAccount;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Salvataggio delle scelte…');
    const input: SaveTelemetryPreferencesRequest = {
      ...(preferences.birthYearRequired ? { birthYear: Number(birthYear) } : {}),
      account: {
        ...(preferences.deploymentMode === 'managed' ? { diagnostics } : {}),
        quality: restricted ? false : quality,
        content: restricted ? false : content,
      },
      ...(preferences.canConfigureInstance
        ? { instance: { diagnostics: instanceDiagnostics, quality: instanceQuality, content: instanceContent } }
        : {}),
    };
    try {
      const saved = await client.saveTelemetryPreferences(input);
      setPreferences(saved);
      setDiagnostics(saved.choices.account.diagnostics ?? true);
      setQuality(saved.choices.account.quality ?? true);
      setContent(saved.choices.account.content ?? false);
      setInstanceDiagnostics(saved.choices.instance?.diagnostics ?? true);
      setInstanceQuality(saved.choices.instance?.quality ?? true);
      setInstanceContent(saved.choices.instance?.content ?? false);
      setBirthYear('');
      setMessage(saved.requiresChoice
        ? 'Scelte dell’account registrate. L’amministratore deve ancora completare le decisioni dell’istanza.'
        : 'Scelte registrate. Puoi modificarle in qualsiasi momento da questa pagina.');
      if (onSaved) onSaved(saved);
      else if (required && !saved.requiresChoice) window.location.reload();
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare le scelte.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>{required ? 'Prima scelta sulla telemetria' : 'Preferenze telemetriche'}</h1>
      <p>Informativa {preferences.informationVersion}. Prima di qualsiasi invio devi completare una scelta esplicita per i livelli disponibili.</p>
      <p>
        Destinazione: {preferences.destination ?? 'nessuna configurata; nessun dato telemetrico viene inviato.'}
      </p>
      {preferences.birthYearRequired && (
        <>
          <p>Per applicare le restrizioni di età raccogliamo soltanto l’anno di nascita.</p>
          <label htmlFor="telemetry-birth-year">Anno di nascita</label>
          <input
            id="telemetry-birth-year"
            data-testid="telemetry-birth-year"
            name="birthYear"
            type="number"
            min={1900}
            max={new Date().getUTCFullYear()}
            step={1}
            value={birthYear}
            onChange={(event) => setBirthYear(event.target.value)}
            required
          />
        </>
      )}
      {(preferences.isMinor || preferences.isTestAccount) && (
        <p>
          {preferences.isTestAccount
            ? 'Questo account di prova resta escluso da Qualità, Contenuti e metriche di prodotto, anche se viene tentato l’opt-in.'
            : 'Per gli account minorenni Qualità e Contenuti restano disattivati e non attivabili.'}
        </p>
      )}
      <form method="post" onSubmit={submit}>
        <fieldset>
          <legend>Diagnostica</legend>
          <p>{preferences.purposes.diagnostics}</p>
          {preferences.deploymentMode === 'managed' ? (
            <label htmlFor="account-diagnostics">
              <input
                id="account-diagnostics"
                data-testid="telemetry-account-diagnostics"
                name="diagnostics"
                type="checkbox"
                checked={diagnostics}
                onChange={(event) => setDiagnostics(event.target.checked)}
              />
              Includi la diagnostica del mio account (default attivo, con opt-out)
            </label>
          ) : preferences.canConfigureInstance ? (
            <label htmlFor="instance-diagnostics">
              <input
                id="instance-diagnostics"
                data-testid="telemetry-instance-diagnostics"
                name="instanceDiagnostics"
                type="checkbox"
                checked={instanceDiagnostics}
                onChange={(event) => setInstanceDiagnostics(event.target.checked)}
              />
              Abilita Diagnostica per l’istanza (default attivo, con opt-out)
            </label>
          ) : (
            <p>Decisione dell’istanza: {preferences.choices.instance?.diagnostics ? 'attiva' : 'disattiva'}.</p>
          )}
        </fieldset>
        <fieldset>
          <legend>Qualità</legend>
          <p>{preferences.purposes.quality}</p>
          {preferences.canConfigureInstance && (
            <label htmlFor="instance-quality">
              <input
                id="instance-quality"
                data-testid="telemetry-instance-quality"
                name="instanceQuality"
                type="checkbox"
                checked={instanceQuality}
                onChange={(event) => setInstanceQuality(event.target.checked)}
              />
              Abilita Qualità per l’istanza (default attivo, con opt-out)
            </label>
          )}
          {preferences.deploymentMode === 'self-hosted' && !preferences.canConfigureInstance && (
            <p>Decisione dell’istanza: {preferences.choices.instance?.quality ? 'attiva' : 'disattiva'}.</p>
          )}
          <label htmlFor="account-quality">
            <input
              id="account-quality"
              data-testid="telemetry-account-quality"
              name="quality"
              type="checkbox"
              checked={restricted ? false : quality}
              onChange={(event) => setQuality(event.target.checked)}
              disabled={restricted}
            />
            Includi il mio account in Qualità (default attivo, con opt-out)
          </label>
        </fieldset>
        <fieldset>
          <legend>Contenuti</legend>
          <p>{preferences.purposes.content}</p>
          {preferences.canConfigureInstance && (
            <label htmlFor="instance-content">
              <input
                id="instance-content"
                data-testid="telemetry-instance-content"
                name="instanceContent"
                type="checkbox"
                checked={instanceContent}
                onChange={(event) => setInstanceContent(event.target.checked)}
              />
              Abilita Contenuti per l’istanza (necessario anche il consenso del learner)
            </label>
          )}
          {preferences.deploymentMode === 'self-hosted' && !preferences.canConfigureInstance && (
            <p>Decisione dell’istanza: {preferences.choices.instance?.content ? 'attiva' : 'disattiva'}.</p>
          )}
          <label htmlFor="account-content">
            <input
              id="account-content"
              data-testid="telemetry-account-content"
              name="content"
              type="checkbox"
              checked={restricted ? false : content}
              onChange={(event) => setContent(event.target.checked)}
              disabled={restricted}
            />
            Autorizzo l’invio dei contenuti del mio account (opt-in)
          </label>
        </fieldset>
        <button type="submit" data-testid="telemetry-choice-submit" disabled={busy || (preferences.birthYearRequired && !birthYear)}>
          {busy ? 'Salvataggio…' : required ? 'Conferma le scelte' : 'Salva le scelte'}
        </button>
      </form>
      <p role="status" aria-live="polite">{message}</p>
      {!required && <p><a href="/telemetry/sent" data-testid="telemetry-sent-link">Dati inviati</a></p>}
      {!required && <a href="/" data-testid="telemetry-back-home">Torna a Mentat</a>}
    </main>
  );
}
