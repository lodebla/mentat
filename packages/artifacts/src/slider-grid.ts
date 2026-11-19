/**
 * The values a slider admits: the positions `min + index * step` inside `[min, max]`. One definition
 * shared by the chart rules (initial value), the deterministic sample, the browser control and the
 * command that records the learner's choice, so that every value one of them admits is admitted by all.
 */
export interface SliderGrid { readonly min: number; readonly max: number; readonly step: number }

/** Digits after the decimal point of the shortest text that reads back as `value`. */
function decimalPlaces(value: number): number {
  const match = /^-?\d*(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) return 0;
  return Math.max(0, (match[1]?.length ?? 0) - Number(match[2] ?? 0));
}

export function sliderPositionCount(slider: SliderGrid): number {
  return Math.floor((slider.max - slider.min) / slider.step + 1e-9) + 1;
}

/**
 * Value of the position `index`. Binary noise (0.30000000000000004) is removed by rounding to the
 * decimals the minimum and the step themselves carry, which never merges two distinct positions.
 */
export function sliderGridValue(slider: SliderGrid, index: number): number {
  const places = Math.min(100, Math.max(decimalPlaces(slider.min), decimalPlaces(slider.step)));
  return Number((slider.min + index * slider.step).toFixed(places));
}

/** True when `value` is exactly one of the positions of the slider. */
export function isSliderPosition(slider: SliderGrid, value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < slider.min || value > slider.max) return false;
  const index = Math.round((value - slider.min) / slider.step);
  return index >= 0 && index < sliderPositionCount(slider) && sliderGridValue(slider, index) === value;
}
