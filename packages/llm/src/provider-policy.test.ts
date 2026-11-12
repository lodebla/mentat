import { describe, expect, it } from 'vitest';
import { applyModelVerificationPayloadPolicy } from './provider-policy';

describe('provider verification payload policy', () => {
  it('uses Anthropic tool choice without sending unsupported strict metadata', () => {
    const result = applyModelVerificationPayloadPolicy({
      tools: [{ name: 'mentat_model_verification', input_schema: { type: 'object' } }],
    }, 'anthropic-messages', 'reviewer');
    const payload = result.payload as { tool_choice: unknown; tools: Array<Record<string, unknown>> };

    expect(payload.tool_choice).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect(payload.tools[0]).not.toHaveProperty('strict');
    expect(result.capabilities).toEqual({ strictTools: false, parallelToolCallsDisabled: true });
  });
});
