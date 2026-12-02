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
