'use client';

import type { PluginProviderChoice } from '@mentat/contract';
import { Callout } from '../ui';
import { pluginProviderKey } from './plugin-provider-state';

/** Offers the provider presets of the installed plugins; free entry stays the first choice. Renders nothing when no plugin declares one. */
export function PluginProviderPicker({ choices, value, disabled, onChoose }: {
  choices: readonly PluginProviderChoice[] | 'failed' | null;
  value: string | null;
  disabled: boolean;
  onChoose: (choice: PluginProviderChoice | null) => void;
}) {
  if (choices === 'failed') {
    return <p className="field-hint" data-testid="model-plugin-provider-failed">Preset dei plugin non disponibili ora: puoi configurare il provider a mano.</p>;
  }
  if (!choices || choices.length === 0) return null;
  return (
    <div className="field">
      <label htmlFor="model-plugin-provider">Preset da plugin installato</label>
      <select
        id="model-plugin-provider"
        data-testid="model-plugin-provider"
        aria-describedby="model-plugin-provider-hint"
        value={value ?? ''}
        onChange={(event) => onChoose(choices.find((choice) => pluginProviderKey(choice) === event.target.value) ?? null)}
        disabled={disabled}
      >
        <option value="">Nessuno: configurazione manuale</option>
        {choices.map((choice) => (
          <option key={pluginProviderKey(choice)} value={pluginProviderKey(choice)}>
            {choice.label} — plugin {choice.pluginName} {choice.version}
          </option>
        ))}
      </select>
      <p className="field-hint" id="model-plugin-provider-hint">
        Il preset imposta solo il trasporto OpenAI-compatible, l’API, l’accesso e i modelli dichiarati dal plugin. Endpoint e chiave li scegli tu qui sotto.
      </p>
    </div>
  );
}

/** The models the chosen preset declares, and what the form will save, shown before saving. */
export function PluginProviderModel({ choice, model, apiLabel, accessLabel, endpointLabel, disabled, onModel }: {
  choice: PluginProviderChoice;
  model: string;
  apiLabel: string;
  accessLabel: string;
  endpointLabel: string | null;
  disabled: boolean;
  onModel: (model: string) => void;
}) {
  const selected = choice.models.find((entry) => entry.id === model);
  return (
    <>
      {choice.models.length > 0 ? (
        <div className="field">
          <label htmlFor="model-name">Modello</label>
          <select id="model-name" data-testid="model-name" value={selected?.id ?? ''} onChange={(event) => onModel(event.target.value)} disabled={disabled} required>
            {!selected && <option value="">Scegli un modello…</option>}
            {choice.models.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} ({entry.id})</option>)}
          </select>
        </div>
      ) : (
        <Callout tone="warning" title="Il plugin non dichiara modelli per questo provider.">
          <p>Scegli un altro preset oppure la configurazione manuale.</p>
        </Callout>
      )}
      <Callout tone="neutral" title="Prima di salvare">
        <dl className="kv" data-testid="model-plugin-provider-summary">
          <dt>Provider</dt>
          <dd>{choice.label}, dal plugin {choice.pluginName} {choice.version}</dd>
          <dt>Trasporto</dt>
          <dd>OpenAI-compatible, API {apiLabel}, accesso {accessLabel}</dd>
          <dt>Endpoint</dt>
          <dd>{endpointLabel ?? 'non ancora scelto'}</dd>
          <dt>Modello</dt>
          <dd>{selected ? <>{selected.name} (<code>{selected.id}</code>)</> : 'non ancora scelto'}</dd>
        </dl>
        <p>Nomi e modelli vengono dal plugin installato dall’operatore, non dal fornitore. Le richieste vanno solo all’endpoint che scegli.</p>
      </Callout>
    </>
  );
}
