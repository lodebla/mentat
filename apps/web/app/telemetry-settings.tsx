'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import type { SaveTelemetryPreferencesRequest, TelemetryPreferences } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Badge, Callout, Disclosure, Field, PageHeader, type Tone } from './ui';
import { Icon, type IconName } from './icons';
import { Feedback, failed, ok, type Notice } from './settings-kit';

interface TelemetrySettingsProps {
  readonly initial: TelemetryPreferences;
  readonly required?: boolean;
  readonly onSaved?: (preferences: TelemetryPreferences) => void;
}

export interface LevelState {
  readonly tone: Tone;
  readonly label: string;
}

const ON: LevelState = { tone: 'success', label: 'Attiva' };
const OFF: LevelState = { tone: 'neutral', label: 'Disattivata' };

export interface TelemetryChoices {
  readonly restricted: boolean;
  readonly diagnostics: boolean;
  readonly quality: boolean;
  readonly content: boolean;
  readonly instanceDiagnostics: boolean;
  readonly instanceQuality: boolean;
  readonly instanceContent: boolean;
}

/** What each level does for this account given the choices: shown live on /telemetry and as a summary in Account. */
export function telemetryLevelStates(preferences: TelemetryPreferences, choices: TelemetryChoices): Record<'diagnostics' | 'quality' | 'content', LevelState> {
  const selfHosted = preferences.deploymentMode === 'self-hosted';
  const admin = preferences.canConfigureInstance;
  const instance = preferences.choices.instance;
  const restrictedState: LevelState = { tone: 'neutral', label: preferences.isTestAccount ? 'Esclusa (account di prova)' : 'Non disponibile' };
  const instanceOff: LevelState = { tone: 'neutral', label: 'Disattivata per l’istanza' };
  const instanceOn: LevelState = { tone: 'success', label: 'Attiva per l’istanza' };
  const accountLevel = (accountOn: boolean, instanceEnabled: boolean | null | undefined): LevelState => {
    if (choices.restricted) return restrictedState;
    if (selfHosted && !instanceEnabled) return instanceOff;
    return accountOn ? ON : OFF;
  };
  return {
    diagnostics: preferences.deploymentMode === 'managed'
      ? (choices.diagnostics ? ON : OFF)
      : (admin ? choices.instanceDiagnostics : instance?.diagnostics) ? instanceOn : instanceOff,
    quality: accountLevel(choices.quality, admin ? choices.instanceQuality : instance?.quality),
    content: accountLevel(choices.content, admin ? choices.instanceContent : instance?.content),
  };
}

/** The saved choices, with the same defaults the form starts from. */
export function savedTelemetryChoices(preferences: TelemetryPreferences): TelemetryChoices {
  return {
    restricted: preferences.isMinor || preferences.isTestAccount,
    diagnostics: preferences.choices.account.diagnostics ?? true,
    quality: preferences.choices.account.quality ?? true,
    content: preferences.choices.account.content ?? false,
    instanceDiagnostics: preferences.choices.instance?.diagnostics ?? true,
    instanceQuality: preferences.choices.instance?.quality ?? true,
    instanceContent: preferences.choices.instance?.content ?? false,
  };
}

/** One telemetry level as a choice card: name and live state, what it collects, then the switches that decide it. */
function LevelCard({ name, icon, purpose, state, children }: { name: string; icon: IconName; purpose: string; state: LevelState; children: ReactNode }) {
  return (
    <fieldset className="telemetry-level" data-state={state.tone}>
      <legend>
        <span className="telemetry-level-icon"><Icon name={icon} /></span>
        <span className="telemetry-level-name">{name}</span>
        <Badge tone={state.tone} dot={state.tone === 'success'}>{state.label}</Badge>
      </legend>
      <p className="telemetry-purpose">{purpose}</p>
      <div className="telemetry-controls">{children}</div>
    </fieldset>
  );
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
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const selectedYear = Number(birthYear);
  const selectedYearIsMinor = preferences.birthYearRequired && birthYear.length === 4
    ? new Date().getUTCFullYear() <= selectedYear + 18
    : preferences.isMinor;
  const restricted = selectedYearIsMinor || preferences.isTestAccount;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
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
      setNotice(ok(saved.requiresChoice
        ? 'Scelte dell’account registrate. L’amministratore deve ancora completare le decisioni dell’istanza.'
        : 'Scelte registrate. Puoi modificarle in qualsiasi momento da questa pagina.'));
      if (onSaved) onSaved(saved);
      else if (required && !saved.requiresChoice) window.location.reload();
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Impossibile salvare le scelte.'));
    } finally {
      setBusy(false);
    }
  }

  const selfHosted = preferences.deploymentMode === 'self-hosted';
  const managed = preferences.deploymentMode === 'managed';
  const admin = preferences.canConfigureInstance;
  const instance = preferences.choices.instance;
  // The state each card shows follows the switches as they are now, before saving: what would leave once confirmed.
  const states = telemetryLevelStates(preferences, { restricted, diagnostics, quality, content, instanceDiagnostics, instanceQuality, instanceContent });
  const instanceDecision = (on: boolean | null | undefined) => (
    <p className="telemetry-instance-decision">Decisione dell’istanza: {on ? 'attiva' : 'disattiva'}.</p>
  );

  return (
    <main className={['telemetry-page', required ? 'telemetry-gate' : ''].join(' ').trim()}>
      <PageHeader
        title={required ? 'Prima scelta sulla telemetria' : 'Preferenze telemetriche'}
        icon="shield"
        description={required
          ? 'Prima di qualsiasi invio scegli, livello per livello, cosa può lasciare questa istanza. Potrai cambiare idea in qualsiasi momento.'
          : 'Cosa può lasciare questa istanza, livello per livello. Le modifiche valgono dal prossimo invio.'}
        actions={!required && <a className="settings-link" href="/telemetry/sent" data-testid="telemetry-sent-link"><Icon name="archive" />Dati inviati</a>}
      />
      <div className="telemetry-meta">
        <Badge tone="info">Informativa {preferences.informationVersion}</Badge>
        {preferences.destination
          ? <span className="telemetry-destination">Destinazione: <code>{preferences.destination}</code></span>
          : <span className="telemetry-destination">Destinazione: nessuna configurata; nessun dato telemetrico viene inviato.</span>}
      </div>
      {(preferences.isMinor || preferences.isTestAccount) && (
        <Callout tone="neutral" icon="lock">
          <p>
            {preferences.isTestAccount
              ? 'Questo account di prova resta escluso da Qualità, Contenuti e metriche di prodotto, anche se viene tentato l’opt-in.'
              : 'Per gli account minorenni Qualità e Contenuti restano disattivati e non attivabili.'}
          </p>
        </Callout>
      )}
      <form method="post" className="telemetry-form" onSubmit={submit}>
        {preferences.birthYearRequired && (
          <Field id="telemetry-birth-year" label="Anno di nascita" hint="Per applicare le restrizioni di età raccogliamo soltanto l’anno di nascita." className="telemetry-birth-year">
            <input
              id="telemetry-birth-year"
              data-testid="telemetry-birth-year"
              name="birthYear"
              type="number"
              inputMode="numeric"
              min={1900}
              max={new Date().getUTCFullYear()}
              step={1}
              value={birthYear}
              onChange={(event) => setBirthYear(event.target.value)}
              aria-describedby="telemetry-birth-year-hint"
              required
            />
          </Field>
        )}
        <div className="telemetry-levels">
          <LevelCard name="Diagnostica" icon="pulse" purpose={preferences.purposes.diagnostics} state={states.diagnostics}>
            {managed ? (
              <label htmlFor="account-diagnostics">
                <input
                  id="account-diagnostics"
                  className="switch"
                  data-testid="telemetry-account-diagnostics"
                  name="diagnostics"
                  type="checkbox"
                  checked={diagnostics}
                  onChange={(event) => setDiagnostics(event.target.checked)}
                />
                Includi la diagnostica del mio account (default attivo, con opt-out)
              </label>
            ) : admin ? (
              <label htmlFor="instance-diagnostics">
                <input
                  id="instance-diagnostics"
                  className="switch"
                  data-testid="telemetry-instance-diagnostics"
                  name="instanceDiagnostics"
                  type="checkbox"
                  checked={instanceDiagnostics}
                  onChange={(event) => setInstanceDiagnostics(event.target.checked)}
                />
                Abilita Diagnostica per l’istanza (default attivo, con opt-out)
              </label>
            ) : instanceDecision(instance?.diagnostics)}
          </LevelCard>
          <LevelCard name="Qualità" icon="chart" purpose={preferences.purposes.quality} state={states.quality}>
            {admin && (
              <label htmlFor="instance-quality">
                <input
                  id="instance-quality"
                  className="switch"
                  data-testid="telemetry-instance-quality"
                  name="instanceQuality"
                  type="checkbox"
                  checked={instanceQuality}
                  onChange={(event) => setInstanceQuality(event.target.checked)}
                />
                Abilita Qualità per l’istanza (default attivo, con opt-out)
              </label>
            )}
            {selfHosted && !admin && instanceDecision(instance?.quality)}
            <label htmlFor="account-quality">
              <input
                id="account-quality"
                className="switch"
                data-testid="telemetry-account-quality"
                name="quality"
                type="checkbox"
                checked={restricted ? false : quality}
                onChange={(event) => setQuality(event.target.checked)}
                disabled={restricted}
              />
              Includi il mio account in Qualità (default attivo, con opt-out)
            </label>
          </LevelCard>
          <LevelCard name="Contenuti" icon="chat" purpose={preferences.purposes.content} state={states.content}>
            {admin && (
              <label htmlFor="instance-content">
                <input
                  id="instance-content"
                  className="switch"
                  data-testid="telemetry-instance-content"
                  name="instanceContent"
                  type="checkbox"
                  checked={instanceContent}
                  onChange={(event) => setInstanceContent(event.target.checked)}
                />
                Abilita Contenuti per l’istanza (necessario anche il consenso del learner)
              </label>
            )}
            {selfHosted && !admin && instanceDecision(instance?.content)}
            <label htmlFor="account-content">
              <input
                id="account-content"
                className="switch"
                data-testid="telemetry-account-content"
                name="content"
                type="checkbox"
                checked={restricted ? false : content}
                onChange={(event) => setContent(event.target.checked)}
                disabled={restricted}
              />
              Autorizzo l’invio dei contenuti del mio account (opt-in)
            </label>
          </LevelCard>
        </div>
        <div className="telemetry-submit">
          <button type="submit" className="large" data-testid="telemetry-choice-submit" disabled={busy || (preferences.birthYearRequired && !birthYear)} aria-busy={busy}>
            {busy ? 'Salvataggio…' : required ? 'Conferma le scelte' : 'Salva le scelte'}
          </button>
          {preferences.birthYearRequired && !birthYear && <span className="field-hint">Indica l’anno di nascita per confermare.</span>}
        </div>
        <Feedback notice={notice} />
      </form>
      <Disclosure summary="Come funzionano queste scelte">
        <p>Prima di qualsiasi invio devi completare una scelta esplicita per i livelli disponibili, secondo l’informativa indicata in alto.</p>
        <p>Diagnostica e Qualità sono attive per impostazione predefinita e si possono disattivare; Contenuti parte solo con un consenso esplicito{selfHosted ? ', e solo se anche l’istanza lo abilita' : ''}.</p>
      </Disclosure>
      {!required && <p className="telemetry-back"><a href="/" data-testid="telemetry-back-home">Torna a Mentat</a></p>}
    </main>
  );
}
