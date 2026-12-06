import type { ModelConfigurationRequest } from '@mentat/contract';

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
