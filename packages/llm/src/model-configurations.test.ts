import { describe, expect, it } from 'vitest';
import {
  createImmutableModelConfiguration,
  defaultModelForRole,
  modelConfigurationId,
  roleRequiresToolVerification,
} from './model-configurations';
import { MODEL_VERIFICATION_PROMPT_VERSION, rolePromptRevisions } from './prompt-revisions';

const base = {
  role: 'reviewer' as const,
  provider: 'openai-compatible' as const,
  api: 'openai-completions' as const,
  accessMode: 'local' as const,
  model: 'test-model',
  endpointCredentialId: '123e4567-e89b-42d3-a456-426614174001',
  apiKeyCredentialId: null,
  parameters: { reasoningEffort: 'high' as const },
};

describe('model configuration identity', () => {
  it('is stable for identical configurations and changes when any invocation input changes', () => {
    const original = modelConfigurationId(base);
    expect(createImmutableModelConfiguration(base)).toMatchObject({
      modelConfigId: original,
      promptVersion: MODEL_VERIFICATION_PROMPT_VERSION,
    });
    expect(original).toMatch(/^[a-f0-9]{64}$/);
    expect(modelConfigurationId({ ...base, parameters: { reasoningEffort: 'high' } })).toBe(original);
    expect(modelConfigurationId({ ...base, model: 'other-model' })).not.toBe(original);
    expect(modelConfigurationId({ ...base, endpointCredentialId: '123e4567-e89b-42d3-a456-426614174002' })).not.toBe(original);
    expect(modelConfigurationId({
      ...base,
      provider: 'openai',
      api: 'openai-responses',
      accessMode: 'subscription',
      endpointCredentialId: null,
    } as const)).not.toBe(original);
    expect(modelConfigurationId({ ...base, api: 'openai-responses' })).not.toBe(original);
    expect(modelConfigurationId({
      ...base,
      accessMode: 'api_key',
      apiKeyCredentialId: '123e4567-e89b-42d3-a456-426614174002',
    })).not.toBe(original);
    expect(modelConfigurationId({ ...base, parameters: { reasoningEffort: 'medium' } })).not.toBe(original);
    expect(modelConfigurationId(base, 'different-pi-ai-version')).not.toBe(original);
  });

  it('carries the revision of the role prompts, and of the loop rules for the Tutor, except for the Reviewer (I17)', () => {
    const summary = { ...base, role: 'continuity_summary' as const, parameters: {} };
    const env = (values: Record<string, string | undefined>): NodeJS.ProcessEnv => ({ ...values, NODE_ENV: 'test' });
    expect(createImmutableModelConfiguration(summary).promptVersion).toBe(rolePromptRevisions(env({})).continuity_summary);
    expect(modelConfigurationId(summary, undefined, 'continuity-summary-prompt-v2')).not.toBe(modelConfigurationId(summary));
    const test = { MENTAT_TEST_MODE: '1', MENTAT_TEST_PROMPT_REVISIONS: '{"solver":"solver-x"}', MENTAT_TEST_RULE_REVISION: 'rules-x' };
    expect(rolePromptRevisions(env(test))).toMatchObject({ solver: 'solver-x', tutor: expect.stringMatching(/\+rules-x$/) });
    expect(rolePromptRevisions(env({ ...test, MENTAT_TEST_MODE: undefined }))).toEqual(rolePromptRevisions(env({})));
    expect(rolePromptRevisions(env({ MENTAT_TEST_MODE: '1', MENTAT_TEST_REVIEWER_PROMPT_VERSION: 'reviewer-x' })).reviewer).toBe('reviewer-x');
  });

  it('uses the approved initial model and reasoning defaults by role', () => {
    expect(defaultModelForRole('tutor')).toEqual({ model: 'gpt-6.1-sol', reasoningEffort: 'low' });
    expect(defaultModelForRole('reviewer')).toEqual({ model: 'gpt-6.1-sol', reasoningEffort: 'high' });
    expect(defaultModelForRole('solver')).toEqual({ model: 'gpt-6-luna', reasoningEffort: 'medium' });
    expect(defaultModelForRole('continuity_summary')).toEqual({ model: 'gpt-6.1-terra', reasoningEffort: 'low' });
    expect(defaultModelForRole('exercise_generator')).toEqual({ model: 'gpt-6.1-sol', reasoningEffort: 'medium' });
    expect(defaultModelForRole('roadmap_generator')).toEqual({ model: 'gpt-6.1-sol', reasoningEffort: 'medium' });
    expect(defaultModelForRole('artifact_generator')).toEqual({ model: 'gpt-6.1-sol', reasoningEffort: 'medium' });

  });

  it('requires an actual structured tool check for roles with tool contracts', () => {
    expect(roleRequiresToolVerification('reviewer')).toBe(true);
    expect(roleRequiresToolVerification('artifact_generator')).toBe(true);
    expect(roleRequiresToolVerification('solver')).toBe(true);
    expect(roleRequiresToolVerification('continuity_summary')).toBe(false);
  });
});
