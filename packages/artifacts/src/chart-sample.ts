import type { ChartControl, SliderControl } from './chart-rules';

/**
 * Deterministic sample of control states on which a chart is executed before it is shown,
 * and the rule that every control must visibly change the drawing (Tutor spec, «Campione
 * deterministico, effetto e stati rotti»). Passing means «supera il campione deterministico».
 */

export type ControlValue = number | string | boolean;
export type ChartState = Readonly<Record<string, ControlValue>>;

export const FULL_SAMPLE_SLIDER_POSITIONS = 25;
export const INTERIOR_SAMPLE_POSITIONS = 5;

function sliderPositionCount(slider: SliderControl): number {
  return Math.floor((slider.max - slider.min) / slider.step + 1e-9) + 1;
}

function onGrid(slider: SliderControl, index: number): number {
  // Avoids binary noise such as 0.30000000000000004 on decimal steps.
  return Number((slider.min + index * slider.step).toPrecision(12));
}

/** Values of one control to try while the others stay at their initial value. */
export function sampleControlValues(control: ChartControl): readonly ControlValue[] {
  if (control.kind === 'menu') return control.options;
  const count = sliderPositionCount(control);
  const values: number[] = [];
  if (count <= FULL_SAMPLE_SLIDER_POSITIONS) {
    for (let index = 0; index < count; index += 1) values.push(onGrid(control, index));
    if (!values.includes(control.max)) values.push(control.max);
    if (!values.includes(control.initial)) values.push(control.initial);
  } else {
    values.push(control.min, control.initial, control.max);
    for (let part = 1; part <= INTERIOR_SAMPLE_POSITIONS; part += 1) {
      values.push(onGrid(control, Math.round((part * (count - 1)) / (INTERIOR_SAMPLE_POSITIONS + 1))));
    }
  }
  return [...new Set(values)].sort((left, right) => left - right);
}

function stateKey(controls: readonly ChartControl[], state: ChartState): string {
  return JSON.stringify(controls.map((control) => state[control.name]));
}

/**
 * All states to execute: the initial one, each control varied alone, then «all at minimum»
 * and «all at maximum» (first and last option for menus). Duplicates are removed.
 */
export function sampleChartStates(controls: readonly ChartControl[]): readonly ChartState[] {
  const initial: ChartState = Object.fromEntries(controls.map((control) => [control.name, control.initial]));
  const states: ChartState[] = [initial];
  for (const control of controls) {
    for (const value of sampleControlValues(control)) states.push({ ...initial, [control.name]: value });
  }
  states.push(Object.fromEntries(controls.map((control) => [control.name, control.kind === 'slider' ? control.min : (control.options[0] ?? control.initial)])));
  states.push(Object.fromEntries(controls.map((control) => [control.name, control.kind === 'slider' ? control.max : (control.options.at(-1) ?? control.initial)])));
  const seen = new Set<string>();
  return states.filter((state) => {
    const key = stateKey(controls, state);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Controls that do not change the drawing. `signatureOf` returns the signature of the data
 * marks for a sampled state. A slider must give distinct signatures for its distinct values
 * among minimum, initial and maximum; a menu must give a distinct signature for every option.
 */
export function controlsWithoutEffect(controls: readonly ChartControl[], signatureOf: (state: ChartState) => string): readonly string[] {
  const initial: ChartState = Object.fromEntries(controls.map((control) => [control.name, control.initial]));
  return controls
    .filter((control) => {
      const values: readonly ControlValue[] = control.kind === 'slider' ? [...new Set([control.min, control.initial, control.max])] : control.options;
      const signatures = values.map((value) => signatureOf({ ...initial, [control.name]: value }));
      return new Set(signatures).size !== signatures.length;
    })
    .map((control) => control.name);
}
