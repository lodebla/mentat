import { describe, expect, it } from 'vitest';
import type { ChartControl } from './chart-rules';
import { controlsWithoutEffect, sampleChartStates, sampleControlValues, type ChartState } from './chart-sample';

const short: ChartControl = { kind: 'slider', name: 'k', min: 0, max: 2, step: 0.5, initial: 1 };
const long: ChartControl = { kind: 'slider', name: 'n', min: 0, max: 600, step: 1, initial: 37 };
const menu: ChartControl = { kind: 'menu', name: 'serie', options: ['a', 'b', 'c'], initial: 'b' };

describe('sampleControlValues', () => {
  it('tries every position of a slider with up to twenty-five positions', () => {
    expect(sampleControlValues(short)).toEqual([0, 0.5, 1, 1.5, 2]);
    expect(sampleControlValues({ kind: 'slider', name: 'p', min: 0, max: 2.4, step: 0.1, initial: 0.3 })).toHaveLength(25);
    expect(sampleControlValues({ kind: 'slider', name: 'p', min: 0, max: 0.3, step: 0.1, initial: 0.1 })).toEqual([0, 0.1, 0.2, 0.3]);
  });

  it('tries minimum, initial, maximum and five equidistant interior grid positions of a longer slider', () => {
    expect(sampleControlValues(long)).toEqual([0, 37, 100, 200, 300, 400, 500, 600]);
    const decimal = sampleControlValues({ kind: 'slider', name: 'p', min: 0, max: 3, step: 0.1, initial: 0 });
    expect(decimal).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3]);
  });

  it('tries every option of a menu', () => {
    expect(sampleControlValues(menu)).toEqual(['a', 'b', 'c']);
  });
});

describe('sampleChartStates', () => {
  it('varies one control at a time and adds all-minimum and all-maximum, without duplicates', () => {
    const states = sampleChartStates([short, menu]);
    expect(states[0]).toEqual({ k: 1, serie: 'b' });
    expect(states).toEqual([
      { k: 1, serie: 'b' },
      { k: 0, serie: 'b' },
      { k: 0.5, serie: 'b' },
      { k: 1.5, serie: 'b' },
      { k: 2, serie: 'b' },
      { k: 1, serie: 'a' },
      { k: 1, serie: 'c' },
      { k: 0, serie: 'a' },
      { k: 2, serie: 'c' },
    ]);
  });

  it('returns the single initial state of a fixed chart', () => {
    expect(sampleChartStates([])).toEqual([{}]);
  });
});

describe('controlsWithoutEffect', () => {
  it('passes when every control changes the drawing', () => {
    expect(controlsWithoutEffect([short, menu], (state) => JSON.stringify(state))).toEqual([]);
  });

  it('flags a slider whose line is redrawn identically on a self-adapting axis', () => {
    expect(controlsWithoutEffect([short, menu], (state) => String(state.serie))).toEqual(['k']);
  });

  it('flags a slider that changes only between two of minimum, initial and maximum', () => {
    const signature = (state: ChartState) => (Number(state.k) >= 1 ? 'high' : 'low');
    expect(controlsWithoutEffect([short], signature)).toEqual(['k']);
  });

  it('counts an initial value equal to the minimum once', () => {
    const atMinimum: ChartControl = { ...short, initial: 0 };
    expect(controlsWithoutEffect([atMinimum], (state) => String(state.k))).toEqual([]);
  });

  it('flags a menu when two options draw the same chart', () => {
    const signature = (state: ChartState) => (state.serie === 'c' ? 'c' : 'ab');
    expect(controlsWithoutEffect([menu], signature)).toEqual(['serie']);
  });
});
