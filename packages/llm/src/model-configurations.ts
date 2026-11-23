import { createHash } from 'node:crypto';
import { PI_AI_VERSION } from '@earendil-works/pi-ai';
import type { ModelConfigurationRequest, ProviderRole } from '@mentat/contract';

export const MODEL_VERIFICATION_PROMPT_VERSION = 'provider-verification-v1';

export type ImmutableModelConfiguration = ModelConfigurationRequest & {
  readonly modelConfigId: string;
  readonly promptVersion: string;
  readonly piAiVersion: string;
};

const defaults: Readonly<Record<ProviderRole, { readonly model: string; readonly reasoningEffort: 'low' | 'medium' | 'high' }>> = {
  tutor: { model: 'gpt-6.1-sol', reasoningEffort: 'low' },
  reviewer: { model: 'gpt-6.1-sol', reasoningEffort: 'high' },
  solver: { model: 'gpt-6-luna', reasoningEffort: 'medium' },
  exercise_generator: { model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
  roadmap_generator: { model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
  artifact_generator: { model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
  continuity_summary: { model: 'gpt-6.1-terra', reasoningEffort: 'low' },
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, canonicalize(entry)]));
  }
  return value;
}

export function createImmutableModelConfiguration(input: ModelConfigurationRequest, piAiVersion = PI_AI_VERSION): ImmutableModelConfiguration {
  const identity = {
    ...input,
    promptVersion: MODEL_VERIFICATION_PROMPT_VERSION,
    piAiVersion,
  };
  const modelConfigId = createHash('sha256').update(JSON.stringify(canonicalize(identity))).digest('hex');
  return { ...identity, modelConfigId };
}

export function modelConfigurationId(input: ModelConfigurationRequest, piAiVersion = PI_AI_VERSION): string {
  return createImmutableModelConfiguration(input, piAiVersion).modelConfigId;
}

export function defaultModelForRole(role: ProviderRole): { readonly model: string; readonly reasoningEffort: 'low' | 'medium' | 'high' } {
  return defaults[role];
}

/** Roles that answer only through a tool: strict schemas, a mandatory call and no parallel calls are eliminatory for them. */
export function roleRequiresToolVerification(role: ProviderRole): boolean {
  return role !== 'continuity_summary';
}
