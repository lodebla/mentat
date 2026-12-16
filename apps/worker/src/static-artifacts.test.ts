import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import { artifactOutput, artifactTool } from './static-artifacts';

const call = (name: string, args: unknown) => ({ type: 'toolCall', id: `call-${name}`, name, arguments: args });
const answer = (...content: unknown[]) => ({ role: 'assistant', content });
const vegaLite = JSON.stringify({ data: { values: [{ x: 1 }] }, mark: 'point', encoding: { x: { field: 'x', type: 'quantitative' } } });
const chart = { type: 'chart', source: vegaLite, semanticSummary: 'Circa 95 intervalli su 100 contengono la vera media.' };
const diagram = { type: 'diagram', source: 'flowchart LR\n  A[Campione] --> B[Intervallo]', semanticSummary: 'Dal campione all’intervallo.' };
const dataSource = { url: 'https://example.org/dati.csv', format: 'csv' };
const admits = (phase: 'diagram' | 'chart' | 'interactive_chart', value: unknown) => Value.Check(artifactTool(phase).parameters as TSchema, value);

// QA 2026-12-16: asked for a diagram, the generator answered a Vega-Lite chart six times in a row; each retry only read `invalid_output`.
describe('artifactOutput', () => {
  it('tells the generator it answered a chart where a diagram was requested, under the rule invalid_output', () => {
    expect(() => artifactOutput(answer(call('submit_artifact', chart)), 'diagram')).toThrow(/^invalid_output: .*"chart".*"diagram"/);
  });

  it.each([
    ['no tool call', answer({ type: 'text', text: 'Ecco il diagramma.' }), /no submit_artifact call/],
    ['two tool calls', answer(call('submit_artifact', diagram), call('submit_artifact', diagram)), /2 tool calls/],
    ['another tool', answer(call('submit_chart', diagram)), /submit_chart/],
    ['an empty field', answer(call('submit_artifact', { ...diagram, semanticSummary: '' })), /\/semanticSummary/],
    ['a diagram with dataSource', answer(call('submit_artifact', { ...diagram, dataSource })), /\/dataSource/],
  ])('says what was wrong with %s', (_, message, detail) => {
    expect(() => artifactOutput(message, 'diagram')).toThrow(/^invalid_output: /);
    expect(() => artifactOutput(message, 'diagram')).toThrow(detail);
  });

  it('accepts the single call of the requested type', () => {
    expect(artifactOutput(answer(call('submit_artifact', diagram)), 'diagram')).toEqual(diagram);
    expect(artifactOutput(answer(call('submit_artifact', { ...chart, dataSource })), 'chart')).toEqual({ ...chart, dataSource });
  });
});

describe('artifactTool', () => {
  it('offers a diagram request only a diagram, without dataSource', () => {
    expect(artifactTool('diagram').name).toBe('submit_artifact');
    expect(admits('diagram', diagram)).toBe(true);
    expect(admits('diagram', chart)).toBe(false);
    expect(admits('diagram', { ...diagram, dataSource })).toBe(false);
  });

  it('offers a chart request only its own chart type, with dataSource', () => {
    expect(admits('chart', { ...chart, dataSource })).toBe(true);
    expect(admits('chart', diagram)).toBe(false);
    expect(admits('interactive_chart', chart)).toBe(false);
    expect(admits('interactive_chart', { ...chart, type: 'interactive_chart' })).toBe(true);
  });
});
