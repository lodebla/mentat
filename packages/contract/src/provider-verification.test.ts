import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ModelConfigurationRequestSchema,
  ModelConfigurationSnapshotSchema,
  ModelVerificationReceiptSchema,
  ModelVerificationRequestSchema,
  ModelVerificationSnapshotSchema,
} from './provider-verification';

const uuid = '123e4567-e89b-42d3-a456-426614174001';
const modelConfigId = 'a'.repeat(64);

describe('provider verification contracts', () => {
  it('returns only safe active-configuration metadata', () => {
    const snapshot = {
      role: 'reviewer',
      modelConfigId,
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'local',
      model: 'local-test-model',
      parameters: { reasoningEffort: 'high' },
      verificationStatus: 'experimental',
      reverificationRequired: true,
      warning: 'Configurazione mai verificata.',
      blockedReason: null,
      failedScenarios: [],
      createdAt: '2026-01-02T03:04:05.000Z',
    };

    expect(Value.Check(ModelConfigurationSnapshotSchema, snapshot)).toBe(true);
    expect(Value.Check(ModelConfigurationSnapshotSchema, { ...snapshot, apiKeyCredentialId: uuid })).toBe(false);
  });

  it('accepts local OpenAI-compatible configurations without exposing a plaintext credential', () => {
    const configuration = {
      role: 'reviewer',
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'local',
      model: 'local-test-model',
      endpointCredentialId: uuid,
      apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'high' },
    };

    expect(Value.Check(ModelConfigurationRequestSchema, configuration)).toBe(true);
    expect(Value.Check(ModelConfigurationRequestSchema, { ...configuration, apiKey: 'not-public' })).toBe(false);
    for (const model of ['a\0b', 'half\ud800', 'ab\u202ecd', 'x\u200by', '  ', 'a'.repeat(161)]) {
      expect(Value.Check(ModelConfigurationRequestSchema, { ...configuration, model })).toBe(false);
    }
    expect(Value.Check(ModelConfigurationRequestSchema, { ...configuration, model: 'lab/\u{20BB7}-v2:8b' })).toBe(true);
  });
  it('accepts ChatGPT subscription configurations only on OpenAI Responses', () => {
    const configuration = {
      role: 'tutor',
      provider: 'openai',
      api: 'openai-responses',
      accessMode: 'subscription',
      model: 'gpt-6.1-sol',
      endpointCredentialId: null,
      apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'low' },
    };

    expect(Value.Check(ModelConfigurationRequestSchema, configuration)).toBe(true);
    expect(Value.Check(ModelConfigurationRequestSchema, {
      ...configuration,
      provider: 'anthropic',
      api: 'anthropic-messages',
    })).toBe(false);
  });

  it('requires explicit approval and scopes an optional project-owned verification', () => {
    expect(Value.Check(ModelVerificationRequestSchema, { role: 'reviewer', approved: true })).toBe(true);
    expect(Value.Check(ModelVerificationRequestSchema, { role: 'reviewer', approved: true, projectId: uuid })).toBe(true);
    expect(Value.Check(ModelVerificationRequestSchema, { role: 'reviewer', approved: true, projectId: 'not-a-uuid' })).toBe(false);
    expect(Value.Check(ModelVerificationRequestSchema, { role: 'reviewer', approved: false })).toBe(false);

    const receipt = {
      status: 'accepted',
      verificationId: uuid,
      workId: uuid,
      role: 'reviewer',
      modelConfigId,
      projectId: uuid,
      acceptedAt: '2026-01-02T03:04:05.000Z',
      declaredConsumption: { scenarios: 5, runsPerScenario: 3, maxInvocations: 30 },
    };
    expect(Value.Check(ModelVerificationReceiptSchema, receipt)).toBe(true);
    expect(Value.Check(ModelVerificationReceiptSchema, { ...receipt, result: 'passed' })).toBe(false);
  });

  it('publishes attempt facts and durable interrupted text without raw provider output', () => {
    const snapshot = {
      verificationId: uuid,
      workId: uuid,
      cycleId: uuid,
      role: 'reviewer',
      modelConfigId,
      projectId: uuid,
      afterSeq: 4,
      status: 'uncertain',
      approvedAt: '2026-01-02T03:04:05.000Z',
      acceptedAt: '2026-01-02T03:04:05.000Z',
      startedAt: '2026-01-02T03:04:06.000Z',
      completedAt: '2026-01-02T03:04:07.000Z',
      attempts: [{
        providerAttemptId: uuid,
        workId: uuid,
        cycleId: uuid,
        modelConfigId,
        attemptNumber: 1,
        status: 'uncertain',
        class: 'uncertain',
        validation: null,
        unavailability: null,
        startedAt: '2026-01-02T03:04:06.000Z',
        completedAt: '2026-01-02T03:04:07.000Z',
        durationMs: 1_000,
        firstTokenMs: 100,
        usage: null,
        catalogEstimateUsd: null,
        providerReportedUsd: null,
        cost: { usd: null, provenance: 'unknown' },
      }],
      outcome: null,
      classification: null,
      blockedReason: null,
      failedScenarios: [],
      scenarios: [{ scenarioId: 'correct', eliminatory: false, passedRuns: 1, failedRuns: 0, unevaluableRuns: 1 }],
      referenceSet: null,
      referenceResults: null,
      interruptedResponse: {
        workId: uuid,
        text: 'Persisted partial response',
        savedAt: '2026-01-02T03:04:06.500Z',
      },
    };
    expect(Value.Check(ModelVerificationSnapshotSchema, snapshot)).toBe(true);
    expect(Value.Check(ModelVerificationSnapshotSchema, {
      ...snapshot,
      interruptedResponse: { ...snapshot.interruptedResponse, rawOutput: 'provider text' },
    })).toBe(false);
    expect(Value.Check(ModelVerificationSnapshotSchema, { ...snapshot, rawOutput: 'provider text' })).toBe(false);
  });
});
