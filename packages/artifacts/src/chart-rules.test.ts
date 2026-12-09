import { describe, expect, it } from 'vitest';
import { checkChartRules, checkExpression, COMPILED_FUNCTIONS } from './chart-rules';

const values = [{ x: 1, y: 2 }, { x: 2, y: 3 }];
const base = { data: { values }, mark: 'line', encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } } };
const slider = { name: 'k', value: 1, bind: { input: 'range', min: 0, max: 5, step: 0.5 } };
const menu = { name: 'serie', value: 'a', bind: { input: 'select', options: ['a', 'b', 'c'] } };

const fixed = (spec: unknown) => checkChartRules({ kind: 'chart', spec });
const interactive = (spec: unknown) => checkChartRules({ kind: 'interactive_chart', spec });
const codes = (result: ReturnType<typeof checkChartRules>) => (result.ok ? [] : result.issues.map((issue) => issue.code));

describe('checkChartRules: controls', () => {
  it('accepts a fixed chart without controls and returns the controls of an interactive one', () => {
    expect(fixed(base)).toEqual({ ok: true, controls: [] });
    expect(interactive({ ...base, params: [slider, menu] })).toEqual({
      ok: true,
      controls: [
        { kind: 'slider', name: 'k', min: 0, max: 5, step: 0.5, initial: 1 },
        { kind: 'menu', name: 'serie', options: ['a', 'b', 'c'], initial: 'a' },
      ],
    });
  });

  it('requires zero controls for a fixed chart and one to three for an interactive one', () => {
    expect(codes(fixed({ ...base, params: [slider] }))).toEqual(['controls_count']);
    expect(codes(interactive(base))).toEqual(['controls_count']);
    const four = ['a', 'b', 'c', 'd'].map((name) => ({ ...slider, name }));
    expect(codes(interactive({ ...base, params: four }))).toEqual(['controls_count']);
    expect(interactive({ ...base, params: four.slice(0, 3) }).ok).toBe(true);
  });

  it.each([
    [{ ...slider, bind: { input: 'range', min: 5, max: 5, step: 1 } }],
    [{ ...slider, bind: { input: 'range', min: 0, max: 5, step: 0 } }],
    [{ ...slider, bind: { input: 'range', min: 0, max: 5, step: -1 } }],
    [{ ...slider, bind: { input: 'range', min: 0, max: 5 } }],
    [{ ...slider, bind: { input: 'range', min: 0, max: 1000, step: 1 } }],
    [{ ...slider, value: 6 }],
    [{ name: 'k', bind: { input: 'range', min: 0, max: 5, step: 1 } }],
  ])('refuses the invalid slider %j', (param) => {
    expect(codes(interactive({ ...base, params: [param] }))).toEqual(['slider_invalid']);
  });

  it('accepts a slider with exactly one thousand positions', () => {
    expect(interactive({ ...base, params: [{ name: 'k', value: 0, bind: { input: 'range', min: 0, max: 999, step: 1 } }] }).ok).toBe(true);
  });

  it.each([
    [{ ...menu, bind: { input: 'select', options: ['a'] } }],
    [{ ...menu, bind: { input: 'select', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] } }],
    [{ ...menu, bind: { input: 'select', options: ['a', { v: 1 }] } }],
    [{ ...menu, bind: { input: 'select', options: ['a', 'a'] } }],
    [{ ...menu, value: 'z' }],
  ])('refuses the invalid menu %j', (param) => {
    expect(codes(interactive({ ...base, params: [param] }))).toEqual(['menu_invalid']);
  });

  it.each([
    [{ name: 'brush', select: 'interval' }],
    [{ name: 'pick', select: { type: 'point' } }],
    [{ name: 'zoom', select: 'interval', bind: 'scales' }],
    [{ name: 'flag', value: true, bind: { input: 'checkbox' } }],
    [{ name: 'free', value: 'x', bind: { input: 'text' } }],
    [{ name: 'derived', expr: 'k * 2' }],
    [{ name: 'k', value: 1 }],
  ])('refuses the control %j', (param) => {
    expect(codes(interactive({ ...base, params: [param] }))).toContain('control_not_allowed');
  });

  it('refuses controls nested in a layer and duplicated names', () => {
    expect(codes(interactive({ ...base, params: [slider], layer: [{ mark: 'line', params: [menu] }] }))).toContain('control_not_allowed');
    expect(codes(interactive({ ...base, params: [slider, slider] }))).toContain('control_not_allowed');
  });
});

describe('checkChartRules: data, marks and style', () => {
  it.each([
    [{ url: 'https://example.com/data.csv' }],
    [{ name: 'runtime' }],
    [{ graticule: true }],
    [{ values, url: 'data.csv' }],
  ])('refuses the data source %j', (data) => {
    const result = fixed({ ...base, data });
    expect(result.ok).toBe(false);
    expect(codes(result).some((code) => code === 'data_not_inline' || code === 'external_address')).toBe(true);
  });

  it('limits hand-written rows to 500 but accepts the embedded copy of a download up to 20,000', () => {
    const rows = (count: number) => Array.from({ length: count }, (_, x) => ({ x, y: x }));
    expect(fixed({ ...base, data: { values: rows(500) } }).ok).toBe(true);
    expect(codes(fixed({ ...base, data: { values: rows(501) } }))).toEqual(['data_too_large']);
    expect(checkChartRules({ kind: 'chart', spec: { ...base, data: { values: rows(20_000) } }, dataEmbeddedFromSource: true }).ok).toBe(true);
    expect(codes(checkChartRules({ kind: 'chart', spec: { ...base, data: { values: rows(20_001) } }, dataEmbeddedFromSource: true }))).toEqual(['data_too_large']);
  });

  it('limits sequence generators to one thousand points and the specification to one megabyte', () => {
    expect(fixed({ ...base, data: { sequence: { start: 0, stop: 10, step: 0.01, as: 'x' } } }).ok).toBe(true);
    expect(codes(fixed({ ...base, data: { sequence: { start: 0, stop: 10.01, step: 0.01 } } }))).toEqual(['data_too_large']);
    expect(codes(fixed({ ...base, data: { sequence: { start: 0, stop: 10, step: 0 } } }))).toEqual(['data_too_large']);
    const heavy = [{ x: 1, note: 'n'.repeat(1_000_001) }];
    expect(codes(fixed({ ...base, data: { values: heavy } }))).toEqual(['data_too_large']);
  });

  it('does not treat the content of data rows as specification', () => {
    const rows = [{ x: 1, y: 2, url: 'https://example.com', calculate: 'random()' }];
    expect(fixed({ ...base, data: { values: rows } }).ok).toBe(true);
  });

  it('accepts the official Vega-Lite schema declaration at the root, and no other address there or below', () => {
    expect(fixed({ $schema: 'https://vega.github.io/schema/vega-lite/v5.json', ...base }).ok).toBe(true);
    expect(fixed({ $schema: 'https://vega.github.io/schema/vega-lite/v5.21.0.json', ...base }).ok).toBe(true);
    expect(codes(fixed({ $schema: 'https://evil.example/schema/vega-lite/v5.json', ...base }))).toContain('external_address');
    expect(codes(fixed({ ...base, layer: [{ $schema: 'https://vega.github.io/schema/vega-lite/v5.json', mark: 'bar' }] }))).toContain('external_address');
  });

  it.each([
    [{ ...base, mark: 'image' }, 'mark_not_allowed'],
    [{ ...base, mark: { type: 'image', url: 'x.png' } }, 'mark_not_allowed'],
    [{ ...base, layer: [{ mark: 'bar' }, { mark: { type: 'image' } }] }, 'mark_not_allowed'],
    [{ ...base, mark: 'hologram' }, 'mark_not_allowed'],
    [{ ...base, config: { background: 'black' } }, 'forbidden_property'],
    [{ ...base, usermeta: { embedOptions: {} } }, 'forbidden_property'],
    [{ ...base, datasets: { main: values } }, 'forbidden_property'],
    [{ ...base, encoding: { ...base.encoding, href: { field: 'link' } } }, 'external_address'],
    [{ ...base, mark: { type: 'point', href: 'https://example.com' } }, 'external_address'],
    [{ ...base, title: { text: 'x', subtitle: '//evil.example/x' } }, 'external_address'],
    [{ ...base, mark: { type: 'text', text: 'data:text/html,<script>' } }, 'external_address'],
  ])('refuses %j with %s', (spec, code) => {
    expect(codes(fixed(spec))).toContain(code);
  });

  it('accepts every standard mark in layers', () => {
    const marks = ['arc', 'area', 'bar', 'boxplot', 'circle', 'errorband', 'errorbar', 'line', 'point', 'rect', 'rule', 'square', 'text', 'tick', 'trail'];
    expect(fixed({ data: { values }, layer: marks.map((mark) => ({ mark: mark === 'errorband' || mark === 'errorbar' ? { type: mark, extent: 'stdev' } : mark })) }).ok).toBe(true);
  });
  it.each([
    [{ ...base, mark: { type: 'point', tooltip: true } }],
    [{ ...base, mark: { type: 'point', tooltip: { content: 'data' } } }],
    [{ ...base, encoding: { ...base.encoding, tooltip: { field: 'object', type: 'nominal' } }, data: { values: [{ x: 1, y: 2, object: { secret: 'nested' } }] } }],
  ])('refuses non-textual tooltips', (spec) => {
    expect(codes(fixed(spec))).toContain('forbidden_property');
  });
  it('does not let generator labelExpr invoke a compiler-only function', () => {
    expect(codes(fixed({ ...base, encoding: { ...base.encoding, x: { ...base.encoding.x, axis: { labelExpr: 'isArray(datum.label)' } } } }))).toContain('function_not_allowed');
  });
  it('counts all generator-written datasets toward the 500-row total', () => {
    const data = { values: Array.from({ length: 300 }, (_, x) => ({ x, y: x })) };
    expect(codes(fixed({ layer: [{ ...base, data }, { ...base, data }] }))).toContain('data_too_large');
  });
  it('rejects random bootstrap aggregate operations even in encoding shorthand', () => {
    expect(codes(fixed({ ...base, encoding: { ...base.encoding, y: { ...base.encoding.y, aggregate: 'ci0' } } }))).toContain('transform_not_allowed');
  });
});

describe('checkChartRules: transforms and expressions', () => {
  const withTransform = (...transform: unknown[]) => fixed({ ...base, transform });

  it('accepts every allowed transform', () => {
    expect(
      withTransform(
        { calculate: 'pow(datum.x, 2)', as: 'x2' },
        { filter: 'datum.x > 0 && isValid(datum.y)' },
        { filter: { field: 'x', range: [0, 5] } },
        { aggregate: [{ op: 'mean', field: 'y', as: 'm' }], groupby: ['x'] },
        { bin: { maxbins: 100 }, field: 'x', as: 'bx' },
        { timeUnit: 'year', field: 'd', as: 'yr' },
        { fold: ['x', 'y'] },
        { joinaggregate: [{ op: 'sum', field: 'y', as: 't' }] },
        { window: [{ op: 'rank', as: 'r' }] },
        { stack: 'y', groupby: ['x'], as: ['y0', 'y1'] },
        { density: 'y', steps: 200 },
        { regression: 'y', on: 'x' },
        { loess: 'y', on: 'x' },
        { quantile: 'y', step: 0.01 },
        { impute: 'y', key: 'x', value: 0 },
        { extent: 'y', param: 'range_y' },
      ),
    ).toEqual({ ok: true, controls: [] });
  });

  it.each([
    [{ sample: 100 }],
    [{ flatten: ['tags'] }],
    [{ pivot: 'k', value: 'v' }],
    [{ lookup: 'id', from: { data: { values: [] }, key: 'id' } }],
    [{ somethingNew: true }],
    ['calculate'],
  ])('refuses the transform %j', (transform) => {
    expect(codes(withTransform(transform))).toContain('transform_not_allowed');
  });

  it.each([
    [{ density: 'y', steps: 201 }],
    [{ density: 'y', maxsteps: 500 }],
    [{ quantile: 'y', step: 0.001 }],
    [{ bin: { maxbins: 101 }, field: 'x', as: 'bx' }],
  ])('refuses the heavy transform %j', (transform) => {
    expect(codes(withTransform(transform))).toContain('transform_too_heavy');
  });

  it('applies the bin limit and the function list inside encodings and conditions', () => {
    expect(codes(fixed({ ...base, encoding: { x: { field: 'x', bin: { maxbins: 500 } } } }))).toEqual(['transform_too_heavy']);
    expect(codes(fixed({ ...base, encoding: { ...base.encoding, color: { condition: { test: 'random() > 0.5', value: 'red' }, value: 'blue' } } }))).toEqual(['function_not_allowed']);
    expect(codes(fixed({ ...base, encoding: { ...base.encoding, opacity: { value: { expr: 'now() % 2' } } } }))).toEqual(['function_not_allowed']);
    expect(codes(interactive({ ...base, params: [slider], transform: [{ filter: { param: 'k' } }] }))).toContain('control_not_allowed');
  });
});

describe('checkExpression', () => {
  it.each([
    'datum.x * k + PI',
    'if(datum.x > 0, sqrt(datum.x), 0)',
    'clamp(densityNormal(datum.x, mu, sigma), 0, 1)',
    'quantileLogNormal(0.5, 0, 1) + cumulativeUniform(datum.x, 0, 1)',
    "replace(lower(trim(datum.name)), ' ', '-')",
    "timeFormat(datetime(2024, 0, 1), '%Y') + format(datum.y, '.2f')",
    'utcyear(datum.d) + utchours(datum.d) + dayofyear(datum.d)',
    'inrange(datum.x, extent([1, 2, 3])) ? peek(reverse([1, 2])) : span([0, 4])',
    'datum["field with space"] > 1 || !isDefined(datum.y)',
  ])('accepts %s', (expression) => {
    expect(checkExpression(expression)).toEqual([]);
  });

  it.each([
    ['random()', 'function_not_allowed'],
    ['now()', 'function_not_allowed'],
    ['sampleNormal(0, 1)', 'function_not_allowed'],
    ['sequence(0, 1000000)', 'function_not_allowed'],
    ["data('source_0')", 'function_not_allowed'],
    ["indata('table', 'x', 1)", 'function_not_allowed'],
    ["modify('table', datum)", 'function_not_allowed'],
    ["regexp('a+', 'g')", 'function_not_allowed'],
    ["test(/a+/, datum.s)", 'function_not_allowed'],
    ['warn(datum.x)', 'function_not_allowed'],
    ['windowSize()', 'function_not_allowed'],
    ["vlSelectionTest('brush_store', datum)", 'function_not_allowed'],
    ['geoArea(null, datum)', 'function_not_allowed'],
    ['zoomLinear([0, 1], 0.5, 2)', 'function_not_allowed'],
    ['timeUnitSpecifier(["year"], {})', 'function_not_allowed'],
    ['datum.name.replace("a", "b")', 'function_not_allowed'],
    ['datum.items.map(1)', 'function_not_allowed'],
    ["replace(datum.s, /a+/g, 'b')", 'regex_not_allowed'],
    ['replace(datum.s, datum.pattern, "b")', 'regex_not_allowed'],
    ['/a+/.source', 'regex_not_allowed'],
    ['datum.x +', 'expression_invalid'],
    ['x = 3', 'expression_invalid'],
  ])('refuses %s with %s', (expression, code) => {
    expect(checkExpression(expression).map((problem) => problem.code)).toContain(code);
  });

  it('accepts compiler-emitted functions only in the compiled list', () => {
    expect(checkExpression('timeUnitSpecifier(["year"], {})', COMPILED_FUNCTIONS)).toEqual([]);
    expect(checkExpression('random()', COMPILED_FUNCTIONS).map((problem) => problem.code)).toEqual(['function_not_allowed']);
  });
});
