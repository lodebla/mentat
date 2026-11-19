import { describe, expect, it } from 'vitest';
import { checkChartRules } from './chart-rules';
import { sampleChartStates, sampleControlValues } from './chart-sample';
import { validateFixedChart, validateInteractiveChart } from './chart-runtime';

const points = { data: { values: [{ x: 1, y: 2 }, { x: 2, y: 4 }, { x: 3, y: 3 }] }, encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } } };
const slider = (bind: object, value: number, name = 'k') => ({ name, value, bind: { input: 'range', ...bind } });

describe('FIXTB T06-6: a mark is visible when it paints with fill or with stroke', () => {
  it('accepts an opaque bar whose stroke is fully transparent', async () => {
    const result = await validateFixedChart({ ...points, mark: { type: 'bar', fill: 'steelblue', strokeOpacity: 0 } });
    expect(result.svg).toContain('<svg');
  });
  it('accepts an opaque point whose fill is fully transparent but whose stroke paints', async () => {
    expect((await validateFixedChart({ ...points, mark: { type: 'point', fillOpacity: 0, stroke: 'steelblue' } })).svg).toContain('<svg');
  });
  it('rejects a point with neither fill nor stroke', async () => {
    await expect(validateFixedChart({ ...points, mark: { type: 'point', fill: null, stroke: null } })).rejects.toThrow('no_visible_marks');
  });
  it('rejects a bar whose only paint is fully transparent', async () => {
    await expect(validateFixedChart({ ...points, mark: { type: 'bar', fill: 'steelblue', fillOpacity: 0, strokeOpacity: 0 } })).rejects.toThrow('no_visible_marks');
  });
  it('rejects a line that does not paint its stroke', async () => {
    await expect(validateFixedChart({ ...points, mark: { type: 'line', strokeOpacity: 0 } })).rejects.toThrow('no_visible_marks');
  });
  it('rejects points of size zero and text that is empty', async () => {
    await expect(validateFixedChart({ ...points, mark: { type: 'point', size: 0 } })).rejects.toThrow('no_visible_marks');
    await expect(validateFixedChart({ ...points, mark: 'text', encoding: { ...points.encoding, text: { value: '' } } })).rejects.toThrow('no_visible_marks');
  });
});

describe('FIXTB T08-2: the control must change what the learner can see', () => {
  const layered = (secondOpacity: number) => ({
    params: [slider({ min: 1, max: 5, step: 1 }, 2, 'carico')],
    data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
    encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } } },
    layer: [
      { mark: 'line', encoding: { y: { field: 'x', type: 'quantitative', scale: { domain: [0, 20] } } } },
      { mark: { type: 'line', opacity: secondOpacity }, transform: [{ calculate: 'datum.x * carico', as: 'scaled' }], encoding: { y: { field: 'scaled', type: 'quantitative', scale: { domain: [0, 20] } } } },
    ],
  });
  it('rejects a control that only moves a fully transparent layer', async () => {
    await expect(validateInteractiveChart(layered(0))).rejects.toThrow('control_without_effect: carico');
  });
  it('accepts the same chart once the layer is visible', async () => {
    const result = await validateInteractiveChart(layered(1));
    expect(result.controls).toHaveLength(1);
  });
});

describe('FIXTB T08-1: the sample keeps distinct positions of a slider with a large offset', () => {
  const big = { kind: 'slider', name: 'k', min: 1_000_000_000_000, max: 1_000_000_000_004, step: 1, initial: 1_000_000_000_002 } as const;
  it('keeps five distinct values and states', () => {
    expect(sampleControlValues(big)).toEqual([1_000_000_000_000, 1_000_000_000_001, 1_000_000_000_002, 1_000_000_000_003, 1_000_000_000_004]);
    expect(sampleChartStates([big]).map((state) => state.k)).toEqual([1_000_000_000_002, 1_000_000_000_000, 1_000_000_000_001, 1_000_000_000_003, 1_000_000_000_004]);
  });
  it('still removes binary noise of decimal steps', () => {
    expect(sampleControlValues({ kind: 'slider', name: 'p', min: 0, max: 0.3, step: 0.1, initial: 0.1 })).toEqual([0, 0.1, 0.2, 0.3]);
    expect(sampleControlValues({ kind: 'slider', name: 'p', min: 0.1, max: 0.7, step: 0.2, initial: 0.3 })).toEqual([0.1, 0.3, 0.5, 0.7]);
  });
  it('rejects a chart that divides by zero at one of the positions the old rounding merged', async () => {
    const spec = {
      params: [slider({ min: 1_000_000_000_000, max: 1_000_000_000_004, step: 1 }, 1_000_000_000_002)],
      data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }] },
      transform: [{ calculate: 'datum.x * (k - 1000000000000) / (k - 1000000000001)', as: 'v' }],
      mark: 'line',
      encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'v', type: 'quantitative', scale: { domain: [0, 10] } } },
    };
    await expect(validateInteractiveChart(spec)).rejects.toThrow('non_finite_data');
  });
});

describe('FIXTB T08-3/T08-4: the values a control admits are the values the learner can send', () => {
  const spec = (param: object) => ({ params: [param], data: { values: [{ x: 1 }, { x: 2 }] }, mark: 'point', encoding: { x: { field: 'x', type: 'quantitative' } } });
  const codes = (param: object) => {
    const checked = checkChartRules({ kind: 'interactive_chart', spec: spec(param) });
    return checked.ok ? [] : checked.issues.map((issue) => issue.code);
  };
  it('refuses an initial value that is not a position of the slider grid, and admits one that is', () => {
    expect(codes(slider({ min: 1, max: 5, step: 2 }, 2))).toEqual(['slider_invalid']);
    expect(codes(slider({ min: 1, max: 5, step: 2 }, 3))).toEqual([]);
    expect(codes(slider({ min: 0, max: 1, step: 0.1 }, 0.3))).toEqual([]);
  });
  it('refuses menu options and control names that the command cannot carry', () => {
    const menu = (options: unknown[], name = 'm') => ({ name, value: options[0], bind: { input: 'select', options } });
    expect(codes(menu(['a'.repeat(200), 'b']))).toEqual([]);
    expect(codes(menu(['a'.repeat(201), 'b']))).toEqual(['menu_invalid']);
    expect(codes(menu(['a', 'b'], 'n'.repeat(101)))).toEqual(['control_not_allowed']);
  });
});
