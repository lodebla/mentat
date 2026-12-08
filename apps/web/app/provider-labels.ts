import type { ModelConfigurationRequest, ProviderRole } from '@mentat/contract';

/** The Italian names of the model roles, as the interface says them: never show a role id like `roadmap_generator` to a person. */
export const PROVIDER_ROLE_LABELS: Readonly<Record<ProviderRole, string>> = {
  tutor: 'Tutor',
  reviewer: 'Revisore',
  solver: 'Solver',
  exercise_generator: 'Generatore di esercizi',
  roadmap_generator: 'Generatore di roadmap',
  artifact_generator: 'Generatore di artefatti',
  continuity_summary: 'Riassunto di continuità',
};

/** What each role receives, as the provider information says it: on «Account» and where an answer waits for that information. */
export const ROLE_DATA_CATEGORIES: Readonly<Record<ProviderRole, string>> = {
  tutor: 'messaggi dell’apprendente e contesto necessario alla conversazione',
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

/** A role's label; an unknown id (newer server) is shown as it is rather than hidden. */
export function providerRoleLabel(role: string): string {
  return PROVIDER_ROLE_LABELS[role as ProviderRole] ?? role;
}

/** A provider's label; free-text providers of older credentials are shown as written. */
export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider as ModelConfigurationRequest['provider']] ?? provider;
}
