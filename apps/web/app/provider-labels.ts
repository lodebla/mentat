import type { ModelConfigurationRequest, ProviderRole } from '@mentat/contract';

/** What each role receives, as the provider information says it: on «Account» and where an answer waits for that information. */
export const ROLE_DATA_CATEGORIES: Readonly<Record<ProviderRole, string>> = {
  tutor: 'messaggi e contesto della conversazione, inclusi i brani pertinenti del Notebook e quelli scelti per una lezione e, per i modelli visivi, le relative immagini; per una contestazione motivata, anche il dubbio, la consegna, la risposta, la valutazione con citazioni e la soluzione',
  reviewer: 'risposta dell’apprendente, esercizio, risposta di riferimento e criteri di valutazione',
  solver: 'problema, risposta e codice pertinente',
  exercise_generator: 'obiettivi di apprendimento, esercizi e contesto richiesto',
  roadmap_generator: 'obiettivi e progressi di apprendimento necessari alla roadmap',
  artifact_generator: 'richiesta, estratti del repository e codice pertinente',
  continuity_summary: 'testo delle sessioni precedenti necessario al riassunto',
};

/** The display names of the model providers (`openai-compatible` → «OpenAI-compatible»). */
export const PROVIDER_LABELS: Readonly<Record<ModelConfigurationRequest['provider'], string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  'openai-compatible': 'OpenAI-compatible',
};

/** A provider's label; free-text providers of older credentials are shown as written. */
export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider as ModelConfigurationRequest['provider']] ?? provider;
}
