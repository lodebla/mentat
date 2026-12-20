import type { PluginProviderChoice } from '@mentat/contract';

/** The part of a role draft that a plugin provider preset fills. `pluginProvider` is the key of the chosen preset, or null for free entry. */
export interface PluginPresetDraft {
  readonly provider: 'openai' | 'anthropic' | 'openai-compatible';
  readonly api: 'openai-responses' | 'openai-completions' | 'anthropic-messages';
  readonly accessMode: 'api_key' | 'subscription' | 'local';
  readonly model: string;
  readonly apiKeyCredentialId: string;
  readonly endpointCredentialId: string;
  readonly pluginProvider: string | null;
}

export function pluginProviderKey(choice: Pick<PluginProviderChoice, 'pluginId' | 'id'>): string {
  return `${choice.pluginId}__${choice.id}`;
}

/**
 * Applies a preset (or free entry, with null) to a draft. A preset sets only the OpenAI-compatible transport, its API, its access mode
 * and one of its declared models; it never picks an endpoint or a key: those are cleared and the administrator chooses them again.
 * Switching preset drops the previous preset's model; going back to free entry drops it too.
 */
export function applyPluginProvider<D extends PluginPresetDraft>(draft: D, choice: PluginProviderChoice | null): D {
  const cleared = { ...draft, apiKeyCredentialId: '', endpointCredentialId: '' };
  if (!choice) return draft.pluginProvider === null ? draft : { ...cleared, pluginProvider: null, model: '' };
  const key = pluginProviderKey(choice);
  if (draft.pluginProvider === key) return draft;
  return {
    ...cleared,
    pluginProvider: key,
    provider: 'openai-compatible',
    api: choice.api,
    accessMode: choice.accessMode,
    model: choice.models[0]?.id ?? '',
  };
}

/** The credential the form sends: with a preset only one the administrator selected explicitly, otherwise the first listed as before. */
export function selectedCredentialId(available: readonly { credentialId: string }[], chosen: string, presetActive: boolean): string {
  return available.find((credential) => credential.credentialId === chosen)?.credentialId
    ?? (presetActive ? '' : available[0]?.credentialId ?? '');
}
