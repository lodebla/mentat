import { describe, expect, it } from 'vitest';
import { openInteractiveChart, validateInteractiveChart } from './chart-runtime';

const slider = { input: 'range', min: 1, max: 5, step: 1 };
const line = (bind: object, options: { effective?: boolean; fixedDomain?: boolean; value?: number } = {}) => ({
  params: [{ name: 'carico', value: options.value ?? 2, bind }],
  data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
  transform: [{ calculate: options.effective === false ? 'datum.x * 2' : 'datum.x * carico', as: 'ritardo' }],
  mark: 'line',
  encoding: {
    x: { field: 'x', type: 'quantitative' },
    y: { field: 'ritardo', type: 'quantitative', ...(options.fixedDomain === false ? {} : { scale: { domain: [0, 20] } }) },
  },
});

describe('interactive chart deterministic sample', () => {
  it('runs every position of a short slider and reports the number of states', async () => {
    const result = await validateInteractiveChart(line(slider));
    expect(result.states).toBe(5);
    expect(result.controls).toEqual([{ kind: 'slider', name: 'carico', min: 1, max: 5, step: 1, initial: 2 }]);
    expect(result.svg).toContain('<svg');
    expect(result.statesMs).toBeGreaterThanOrEqual(0);
  });

  it('rejects a slider that does not change the data marks', async () => {
    await expect(validateInteractiveChart(line(slider, { effective: false }))).rejects.toThrow('control_without_effect: carico');
  });

  it('rejects a slider whose effect is hidden by an axis that rescales itself', async () => {
    await expect(validateInteractiveChart(line(slider, { fixedDomain: false }))).rejects.toThrow('control_without_effect: carico');
  });

  it('rejects a menu whose options draw the same marks', async () => {
    const spec = {
      params: [{ name: 'serie', value: 'a', bind: { input: 'select', options: ['a', 'b'] } }],
      data: { values: [{ x: 1, y: 2 }, { x: 2, y: 3 }] },
      mark: 'point',
      encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } },
    };
    await expect(validateInteractiveChart(spec)).rejects.toThrow('control_without_effect: serie');
  });

  it('accepts a menu whose options change the marks', async () => {
    const spec = {
      params: [{ name: 'serie', value: 'a', bind: { input: 'select', options: ['a', 'b', 'c'] } }],
      data: { values: [{ x: 1, a: 2, b: 5, c: 8 }, { x: 2, a: 3, b: 1, c: 9 }] },
      transform: [{ calculate: 'datum[serie]', as: 'v' }],
      mark: 'point',
      encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'v', type: 'quantitative', scale: { domain: [0, 10] } } },
    };
    const result = await validateInteractiveChart(spec);
    expect(result.states).toBe(3);
  });

  it('rejects a state that becomes non finite or empty', async () => {
    // Only the minimum of the slider divides by zero: the initial state alone would pass.
    await expect(validateInteractiveChart({ ...line({ input: 'range', min: 0, max: 4, step: 1 }), transform: [{ calculate: '10 / carico', as: 'ritardo' }] })).rejects.toThrow('non_finite_data');
    // Fixed domains on both axes: the filtered-out state is empty, not a scale warning.
    const emptied = { ...line(slider), transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }, { filter: 'carico < 4' }], encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 20] } } } };
    await expect(validateInteractiveChart(emptied)).rejects.toThrow('no_visible_marks');
    // Without fixed domains Vega itself warns about the empty state: also a rejection.
    await expect(validateInteractiveChart({ ...line(slider), transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }, { filter: 'carico < 4' }] })).rejects.toThrow('vega_warning');
  });

  it('rejects checkboxes, selections and a missing control', async () => {
    await expect(validateInteractiveChart(line({ input: 'checkbox' }))).rejects.toThrow('control_not_allowed');
    const fixed = Object.fromEntries(Object.entries(line(slider)).filter(([key]) => key !== 'params'));
    await expect(validateInteractiveChart(fixed)).rejects.toThrow('controls_count');
  });

  it('is deterministic and counts states with several controls', async () => {
    const spec = {
      params: [
        { name: 'carico', value: 2, bind: slider },
        { name: 'serie', value: 'a', bind: { input: 'select', options: ['a', 'b'] } },
      ],
      data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }] },
      transform: [{ calculate: 'datum.x * carico * (serie == "a" ? 1 : 2)', as: 'ritardo' }],
      mark: 'line',
      encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 40] } } },
    };
    const first = await validateInteractiveChart(spec);
    const second = await validateInteractiveChart(spec);
    // initial, four other slider positions, the other menu option and «all at maximum»; «all at minimum» repeats a state.
    expect(first.states).toBe(7);
    expect(second.states).toBe(7);
    expect(second.svg).toBe(first.svg);
  });
});

describe('interactive chart in the browser runtime', () => {
  it('recomputes the drawing locally when a control value changes', async () => {
    const chart = await openInteractiveChart(line(slider));
    try {
      const initial = await chart.svg();
      const changed = await chart.set({ carico: 5 });
      expect(changed).toContain('<svg');
      expect(changed).not.toBe(initial);
      expect(await chart.set({ carico: 2 })).toBe(initial);
    } finally {
      chart.close();
    }
  });
});
