import { describe, expect, it } from 'vitest';
import { anthropicPluginLimit, applyModelVerificationPayloadPolicy } from './provider-policy';

const verificationTool = { name: 'submit_summary', input_schema: { type: 'object' } };

describe('provider verification payload policy', () => {
  it('indicates an installation crossing Anthropic limits without claiming a pre-existing incompatibility is a plugin fault', () => {
    const simple = { parameters: { type: 'object', properties: {} } };
    const extension = { parameters: { properties: { input: { properties: { word: { anyOf: [{ type: 'string' }, { type: 'number' }] } }, required: ['word'] } } } };
    expect(anthropicPluginLimit(Array(19).fill(simple), [simple])).toBeNull();
    expect(anthropicPluginLimit(Array(20).fill(simple), [simple])).toContain('21 strumenti');
    expect(anthropicPluginLimit(Array(21).fill(simple), [simple])).toBeNull();
    expect(anthropicPluginLimit(Array(16).fill(extension), [extension])).toContain('17 parametri con unione');
    const options = { parameters: { properties: { a: {}, b: {} } } };
    expect(anthropicPluginLimit(Array(12).fill(options), [extension])).toContain('25 parametri facoltativi');
  });

  it.each([
    ['without thinking', {}],
    ['with thinking disabled', { thinking: { type: 'disabled' } }],
  ])('forces the tool on Anthropic %s, without sending unsupported strict metadata', (_, thinking) => {
    const result = applyModelVerificationPayloadPolicy({ ...thinking, tools: [verificationTool] }, 'anthropic-messages', 'reviewer');
    const payload = result.payload as { tool_choice: unknown; tools: Array<Record<string, unknown>> };

    expect(payload.tool_choice).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect(payload.tools[0]).not.toHaveProperty('strict');
    expect(result.capabilities).toEqual({ strictTools: false, parallelToolCallsDisabled: true });
  });

  it('does not force the tool on Anthropic when thinking is on, which Anthropic refuses with a 400', () => {
    // As pi-ai 1.10.0 builds it for `claude-opus-5-5` (forceAdaptiveThinking, supportsMidConvoEffort) with reasoning "low".
    const result = applyModelVerificationPayloadPolicy({
      model: 'claude-opus-5-5',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Verifica' }] },
        { role: 'system', content: [], output_config: { effort: 'low' } },
      ],
      max_tokens: 128000,
      stream: true,
      system: [{ type: 'text', text: 'Submit a summary.', cache_control: { type: 'ephemeral' } }],
      tools: [verificationTool],
      thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      output_config: { effort: 'low' },
    }, 'anthropic-messages', 'artifact_generator');
    const payload = result.payload as { tool_choice: unknown; thinking: unknown };

    expect(payload.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(payload.thinking).toEqual({ type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
    expect(result.capabilities).toEqual({ strictTools: false, parallelToolCallsDisabled: true });
  });
});
