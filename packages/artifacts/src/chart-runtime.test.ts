import { describe, expect, it } from 'vitest';
import { validateFixedChart, validateInteractiveChart, checkCompiledChart, refusingLoader } from './chart-runtime';

const base = { data: { values: [2, 3, 3, 3, 4, 30, 2, 3, 4].map((y, index) => ({ x: index + 1, y, d: `2026-${String(index + 1).padStart(2, '0')}-01`, group: index < 6 ? 'A' : 'B' })) }, mark: 'point', encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } } };

describe('fixed chart deterministic execution', () => {
  it('renders with the interpreter and no container; original nulls remain admissible', async () => {
    const result = await validateFixedChart({ ...base, data: { values: [{ x: 1, y: null }, { x: 2, y: 4 }] } });
    expect(result.svg).toContain('<svg');
    expect(result.states).toBe(1);
  });
  it.each([
    ['calculate', { calculate: 'pow(datum.x,2)', as: 'z' }],
    ['filter', { filter: 'datum.x>1' }],
    ['aggregate', { aggregate: [{ op: 'mean', field: 'y', as: 'y' }], groupby: ['x'] }],
    ['bin', { bin: { maxbins: 10 }, field: 'x', as: 'binX' }],
    ['timeUnit', { timeUnit: 'yearmonth', field: 'd', as: 'month' }],
    ['fold', { fold: ['x', 'y'] }],
    ['joinaggregate', { joinaggregate: [{ op: 'sum', field: 'y', as: 'total' }] }],
    ['window', { window: [{ op: 'rank', as: 'rank' }], sort: [{ field: 'x' }] }],
    ['stack', { stack: 'y', groupby: ['x'], as: ['low', 'high'] }],
    ['density', { density: 'y', steps: 20, as: ['x', 'y'] }],
    ['regression', { regression: 'y', on: 'x' }],
    ['loess', { loess: 'y', on: 'x', bandwidth: 1 }],
    ['quantile', { quantile: 'y', step: 0.1, as: ['x', 'y'] }],
    ['impute', { impute: 'y', key: 'x', value: 0 }],
    ['extent', { extent: 'y', param: 'rangeY' }],
  ])('executes the explicitly allowed %s transform', async (_name, transform) => {
    expect((await validateFixedChart({ ...base, transform: [transform] })).svg).toContain('<svg');
  });
  it.each(['arc', 'area', 'bar', 'boxplot', 'circle', 'errorband', 'errorbar', 'line', 'point', 'rect', 'rule', 'square', 'text', 'tick', 'trail'])('executes the explicitly allowed %s mark', async (mark) => {
    const spec = mark === 'arc' ? { data: base.data, mark, encoding: { theta: { field: 'y', type: 'quantitative' } } } : mark === 'text' ? { ...base, mark, encoding: { ...base.encoding, text: { field: 'group' } } } : ['boxplot', 'errorband', 'errorbar'].includes(mark) ? { ...base, mark: mark === 'boxplot' ? mark : { type: mark, extent: 'stdev' }, encoding: { x: { field: 'group', type: 'nominal' }, y: base.encoding.y } } : { ...base, mark };
    expect((await validateFixedChart(spec)).svg).toContain('<svg');
  });
  it('accepts compiler-emitted timeUnitSpecifier with temporal encoding', async () => {
    expect((await validateFixedChart({ ...base, encoding: { x: { field: 'd', type: 'temporal', timeUnit: 'yearmonth' }, y: base.encoding.y } })).svg).toContain('<svg');
    expect(() => checkCompiledChart({ signal: 'timeUnitSpecifier(["year","month"])' })).not.toThrow();
  });
  it.each([
    [{ ...base, transform: [{ calculate: '1/0', as: 'bad' }] }, 'non_finite_data'],
    [{ ...base, transform: [{ filter: 'false' }], encoding: { x: { ...base.encoding.x, scale: { domain: [0, 5] } }, y: { ...base.encoding.y, scale: { domain: [0, 5] } } } }, 'no_visible_marks'],
    [{ ...base, data: { values: [] }, encoding: { x: { ...base.encoding.x, scale: { domain: [0, 5] } }, y: { ...base.encoding.y, scale: { domain: [0, 5] } } } }, 'no_visible_marks'],
    [{ ...base, encoding: { x: { field: 'missing', type: 'quantitative' }, y: base.encoding.y } }, 'vega_warning'],
    [{ ...base, transform: [{ calculate: 'sqrt(-1)', as: 'bad' }] }, 'non_finite_data'],
    [{ ...base, transform: [{ calculate: 'random()', as: 'bad' }] }, 'function_not_allowed'],
    [{ ...base, mark: 'image' }, 'mark_not_allowed'],
    [{ ...base, data: { url: 'https://example.test/data' } }, 'data_not_inline'],
  ])('rejects broken or forbidden charts', async (spec, reason) => {
    await expect(validateFixedChart(spec)).rejects.toThrow(String(reason));
  });
  it('refuses a compiled forbidden function or regex even outside generator expressions', () => {
    expect(() => checkCompiledChart({ marks: [{ encode: { update: { x: { signal: 'random()' } } } }] })).toThrow('function_not_allowed');
    expect(() => checkCompiledChart({ signal: 'test(/x/,datum.x)' })).toThrow();
  });
  it('rejects every loader operation', async () => {
    await expect(refusingLoader.load()).rejects.toThrow('external_loading_forbidden');
    await expect(refusingLoader.sanitize()).rejects.toThrow('external_loading_forbidden');
  });
  it('enforces the calculated dataset row limit', async () => {
    await expect(validateFixedChart(base, undefined, 2)).rejects.toThrow('too_many_calculated_rows');
  });
  it('refuses facet output that needs the forbidden data-access function', async () => {
    const spec = { data: base.data, facet: { field: 'group', type: 'nominal' }, spec: { mark: 'line', transform: [{ density: 'y', steps: 50, as: ['x', 'y'] }], encoding: base.encoding } };
    await expect(validateFixedChart(spec, undefined, 20)).rejects.toThrow('function_not_allowed');
  });
  it('rejects a calculated non-text tooltip', async () => {
    await expect(validateFixedChart({ ...base, transform: [{ calculate: '{secret: 1}', as: 'object' }], encoding: { ...base.encoding, tooltip: { field: 'object', type: 'nominal' } } })).rejects.toThrow('non_text_tooltip');
  });
  // Vega-Lite compiles a list of tooltip fields into one object of formatted texts, `{"Titolo": format(datum.x, "")}`.
  it('accepts a tooltip listing several fields, each shown as text', async () => {
    expect((await validateFixedChart({ ...base, encoding: { ...base.encoding, tooltip: [{ field: 'x', type: 'quantitative', title: 'Posizione' }, { field: 'group', type: 'nominal' }] } })).svg).toContain('<svg');
  });
  it('rejects a tooltip list with a calculated object among its fields', async () => {
    await expect(validateFixedChart({ ...base, transform: [{ calculate: '{secret: 1}', as: 'object' }], encoding: { ...base.encoding, tooltip: [{ field: 'x', type: 'quantitative' }, { field: 'object', type: 'nominal' }] } })).rejects.toThrow('non_text_tooltip');
  });
  // The interactive chart a verification run wrote for the slider scenario (model_verification_runs 3a9f4f7c, artifact_generator).
  it('accepts an interactive chart whose tooltip lists the slider-dependent fields', async () => {
    const spec = {
      $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
      title: { text: 'Ritardo di replica al variare del carico', subtitle: 'Simulazione illustrativa: dati sintetici, non misurazioni reali' },
      width: 600, height: 340,
      params: [{ name: 'carico', value: 1, bind: { input: 'range', min: 1, max: 5, step: 1, name: 'Carico (livello): ' } }],
      data: { values: [8, 9, 10, 9, 11, 10, 12].map((ritardo, minuto) => ({ minuto, ritardo_base_ms: ritardo })) },
      transform: [{ calculate: 'datum.ritardo_base_ms * carico * carico', as: 'ritardo_ms' }, { calculate: 'carico', as: 'livello_carico' }],
      mark: { type: 'line', point: true },
      encoding: {
        x: { field: 'minuto', type: 'quantitative', title: 'Tempo (minuti)', scale: { domain: [0, 6] }, axis: { tickMinStep: 1 } },
        y: { field: 'ritardo_ms', type: 'quantitative', title: 'Ritardo di replica (ms)', scale: { domain: [0, 300] } },
        tooltip: [{ field: 'minuto', type: 'quantitative', title: 'Minuto' }, { field: 'livello_carico', type: 'quantitative', title: 'Livello di carico' }, { field: 'ritardo_ms', type: 'quantitative', title: 'Ritardo (ms)' }],
      },
    };
    expect((await validateInteractiveChart(spec)).states).toBe(5);
  });
});
