import { compile, type TopLevelSpec } from 'vega-lite';
import { parse, View, type Runtime, type Spec } from 'vega';
import { expressionInterpreter } from 'vega-interpreter';
import { checkChartRules, checkExpression, COMPILED_FUNCTIONS, DEFAULT_CHART_LIMITS, type ChartControl, type ChartLimits } from './chart-rules';
import { controlsWithoutEffect, sampleChartStates, type ChartState } from './chart-sample';
import { isRecord } from './type-guards';

export const refusingLoader = {
  load: async (): Promise<never> => { throw new Error('external_loading_forbidden'); },
  sanitize: async (): Promise<never> => { throw new Error('external_loading_forbidden'); },
  http: async (): Promise<never> => { throw new Error('external_loading_forbidden'); },
  file: async (): Promise<never> => { throw new Error('external_loading_forbidden'); },
};

/** A compiled specification is still untrusted: inspect every executable expression. */
export function checkCompiledChart(value: unknown): void {
  if (Array.isArray(value)) { for (const child of value) checkCompiledChart(child); return; }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (['expr', 'signal', 'update', 'init', 'test'].includes(key) && typeof child === 'string') {
      const issues = checkExpression(child, COMPILED_FUNCTIONS);
      if (issues.length) throw new Error(issues[0]!.code + ': ' + issues[0]!.message);
    }
    checkCompiledChart(child);
  }
}


function hasRequestedTooltip(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasRequestedTooltip);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) => key === 'tooltip' ? child !== null && child !== false : key !== 'data' && hasRequestedTooltip(child));
}

function removeAutomaticTooltips(value: unknown): void {
  if (Array.isArray(value)) { for (const child of value) removeAutomaticTooltips(child); return; }
  if (!isRecord(value)) return;
  delete value.tooltip;
  for (const [key, child] of Object.entries(value)) if (key !== 'values') removeAutomaticTooltips(child);
}

/**
 * Tooltip text: a string, or the record Vega-Lite compiles from a list of tooltip fields, `{"Titolo": format(datum.x, "")}`,
 * whose values are all strings. A nested object, array or other value is never accepted as text.
 */
function isTextTooltip(tooltip: unknown): boolean {
  return tooltip === undefined || tooltip === null || typeof tooltip === 'string' || (isRecord(tooltip) && Object.values(tooltip).every((value) => typeof value === 'string'));
}


const SIGNATURE_PROPERTIES = ['x', 'y', 'x2', 'y2', 'width', 'height', 'fill', 'stroke', 'opacity', 'size', 'shape', 'text', 'startAngle', 'endAngle', 'innerRadius', 'outerRadius', 'radius'] as const;

interface PreparedChart {
  readonly controls: readonly ChartControl[];
  readonly runtime: Runtime;
  readonly datasetNames: ReadonlySet<string>;
  readonly warnings: unknown[];
  readonly logger: { level: () => number; error: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; info: () => void; debug: () => void };
  readonly compileMs: number;
  readonly parseMs: number;
}

/** Rules, compilation and parsing shared by the worker's checks and the browser's local recomputation. */
function prepareChart(kind: 'chart' | 'interactive_chart', spec: unknown, limits: ChartLimits): PreparedChart {
  const started = performance.now();
  const checked = checkChartRules({ kind, spec }, limits);
  if (!checked.ok) throw new Error(checked.issues[0]!.code + ': ' + checked.issues[0]!.message);
  const warnings: unknown[] = [];
  const logger = { level: () => 0, error: (...args: unknown[]) => { warnings.push(args); }, warn: (...args: unknown[]) => { warnings.push(args); }, info: () => {}, debug: () => {} };
  // No generator-owned style or configuration; output dimensions are Mentat's.
  const compiled = compile({ ...(spec as TopLevelSpec), width: 280, height: 180, config: { view: { stroke: null }, font: 'sans-serif' } } as TopLevelSpec, { logger: logger as never }).spec;
  checkCompiledChart(compiled);
  // Compound boxplots add object tooltips even with encoding.tooltip=null.
  if (!hasRequestedTooltip(spec)) removeAutomaticTooltips(compiled);
  if (warnings.length) throw new Error('vega_warning: ' + JSON.stringify(warnings));
  const compiledAt = performance.now();
  const runtime = parse(compiled as Spec, undefined, { ast: true });
  const parsedAt = performance.now();
  const datasetNames = new Set<string>();
  const declaredDatasets = (node: unknown): void => {
    if (Array.isArray(node)) { for (const child of node) declaredDatasets(child); return; }
    if (!isRecord(node)) return;
    if (Array.isArray(node.data)) for (const data of node.data) if (isRecord(data) && typeof data.name === 'string') datasetNames.add(data.name);
    for (const [key, child] of Object.entries(node)) if (key !== 'values') declaredDatasets(child);
  };
  declaredDatasets(compiled);
  return { controls: checked.controls, runtime, datasetNames, warnings, logger, compileMs: Math.round(compiledAt - started), parseMs: Math.round(parsedAt - started) };
}

function newView(prepared: PreparedChart): View {
  const view = new View(prepared.runtime, { renderer: 'none', loader: refusingLoader, expr: expressionInterpreter });
  view.logger(prepared.logger as never);
  return view;
}

/** Number rounded to 0.1 px; everything else as text. */
function signatureValue(value: unknown): unknown {
  if (typeof value === 'number') return Math.round(value * 10) / 10;
  if (value === undefined || value === null || typeof value === 'string' || typeof value === 'boolean') return value ?? null;
  return JSON.stringify(value);
}

/** A color paints when it is set, is not transparent, and its opacity is not zero. */
function paints(color: unknown, opacity: unknown): boolean {
  return color !== undefined && color !== null && color !== 'transparent' && opacity !== 0;
}

/**
 * Whether an item draws something: not fully transparent, with extent where the mark type has one, and
 * painting with its fill or with its stroke (alternatives, not both required). Text paints with its fill
 * and only when it has characters.
 */
function isVisibleItem(marktype: string, item: Record<string, unknown>): boolean {
  if (item.opacity === 0) return false;
  if (marktype === 'rect' && !(Number(item.width) > 0 && Number(item.height) > 0)) return false;
  if (marktype === 'symbol' && item.size === 0) return false;
  if (marktype === 'text') return item.text !== undefined && item.text !== null && item.text !== '' && paints(item.fill, item.fillOpacity);
  return paints(item.fill, item.fillOpacity) || (paints(item.stroke, item.strokeOpacity) && item.strokeWidth !== 0);
}

/**
 * Broken-state rules for the current state of a view, and the signature of its data marks: the visible
 * properties of the items of `mark` nodes only, so axes, legends and titles cannot simulate a change.
 */
function inspectState(view: View, prepared: PreparedChart, maxCalculatedRows: number): { rows: number; signature: string } {
  if (prepared.warnings.length) throw new Error('vega_warning: ' + JSON.stringify(prepared.warnings));
  let rows = 0;
  const finite = (value: unknown): void => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non_finite_data');
    if (Array.isArray(value)) { for (const child of value) finite(child); }
    else if (isRecord(value)) { for (const child of Object.values(value)) finite(child); }
  };
  // getState's documented predicate visits datasets in every nested mark context.
  view.getState({ recurse: true, data: (name, dataset: unknown) => {
    if (typeof name === 'string' && prepared.datasetNames.has(name) && isRecord(dataset) && isRecord(dataset.values) && Array.isArray(dataset.values.value)) {
      const values = dataset.values.value;
      if (values.length > maxCalculatedRows) throw new Error('too_many_calculated_rows');
      rows += values.length;
      finite(values);
    }
    return false;
  } });
  let visible = 0;
  const marks: unknown[] = [];
  const geometry = ['x', 'y', 'x2', 'y2', 'width', 'height', 'size', 'angle', 'radius', 'innerRadius', 'outerRadius', 'startAngle', 'endAngle', 'opacity'];
  const walk = (value: unknown): void => {
    if (!isRecord(value)) return;
    if (value.role === 'mark' && Array.isArray(value.items)) {
      const items: unknown[] = [];
      for (const item of value.items) {
        if (!isRecord(item) || item.defined === false) continue;
        for (const key of geometry) if (typeof item[key] === 'number' && !Number.isFinite(item[key])) throw new Error('non_finite_geometry');
        const shown = isVisibleItem(String(value.marktype), item);
        if (shown) visible++;
        if (!isTextTooltip(item.tooltip)) throw new Error('non_text_tooltip');
        // The signature reads only what the learner can see: a fully transparent item cannot make a control look effective.
        if (shown) items.push(SIGNATURE_PROPERTIES.map((key) => signatureValue(item[key])));
      }
      marks.push([value.marktype, items]);
    }
    if (Array.isArray(value.items)) for (const item of value.items) walk(item);
  };
  // Vega's Scene declaration omits the root property returned by scenegraph().
  const scene: unknown = view.scenegraph();
  if (isRecord(scene)) walk(scene.root);
  if (!visible) throw new Error('no_visible_marks');
  if (prepared.warnings.length) throw new Error('vega_warning: ' + JSON.stringify(prepared.warnings));
  return { rows, signature: JSON.stringify(marks) };
}

function safeSvg(svg: string, prepared: PreparedChart): string {
  if (prepared.warnings.length) throw new Error('vega_warning: ' + JSON.stringify(prepared.warnings));
  if (/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(svg)) throw new Error('unsafe_svg');
  return svg;
}

export async function validateFixedChart(spec: unknown, limits: ChartLimits = DEFAULT_CHART_LIMITS, maxCalculatedRows = 50_000): Promise<{ svg: string; states: number; rows: number; parseMs: number; renderMs: number }> {
  const prepared = prepareChart('chart', spec, limits);
  const parsedAt = performance.now();
  const view = newView(prepared);
  try {
    await view.runAsync();
    const { rows } = inspectState(view, prepared, maxCalculatedRows);
    const svg = safeSvg(await view.toSVG(), prepared);
    return { svg, states: 1, rows, parseMs: prepared.parseMs, renderMs: Math.round(performance.now() - parsedAt) };
  } finally { view.finalize(); }
}

export interface InteractiveChartValidation {
  readonly svg: string;
  readonly states: number;
  readonly rows: number;
  readonly controls: readonly ChartControl[];
  readonly compileMs: number;
  readonly parseMs: number;
  readonly statesMs: number;
  readonly renderMs: number;
}

function applyState(view: View, controls: readonly ChartControl[], state: ChartState): void {
  // A parameter that no part of the chart uses has no signal: nothing changes, and the effect rule rejects it.
  for (const control of controls) {
    try { view.signal(control.name, state[control.name]); } catch { /* unbound parameter */ }
  }
}

/**
 * Runs the chart on the deterministic sample of control states. Every state applies the controls and is
 * checked for broken output; every control must change the signature of the data marks. Passing
 * means «supera il campione deterministico», never correctness on every state.
 */
export async function validateInteractiveChart(spec: unknown, limits: ChartLimits = DEFAULT_CHART_LIMITS, maxCalculatedRows = 50_000): Promise<InteractiveChartValidation> {
  const prepared = prepareChart('interactive_chart', spec, limits);
  const view = newView(prepared);
  try {
    const statesStarted = performance.now();
    await view.runAsync();
    const states = sampleChartStates(prepared.controls);
    const key = (state: ChartState) => JSON.stringify(prepared.controls.map((control) => state[control.name]));
    const signatures = new Map<string, string>();
    let rows = 0;
    for (const state of states) {
      applyState(view, prepared.controls, state);
      await view.runAsync();
      const inspected = inspectState(view, prepared, maxCalculatedRows);
      rows = Math.max(rows, inspected.rows);
      signatures.set(key(state), inspected.signature);
    }
    const ineffective = controlsWithoutEffect(prepared.controls, (state) => signatures.get(key(state)) ?? '');
    if (ineffective.length) throw new Error('control_without_effect: ' + ineffective.join(', '));
    const statesMs = Math.round(performance.now() - statesStarted);
    const renderStarted = performance.now();
    applyState(view, prepared.controls, states[0]!);
    await view.runAsync();
    const svg = safeSvg(await view.toSVG(), prepared);
    return { svg, states: states.length, rows, controls: prepared.controls, compileMs: prepared.compileMs, parseMs: prepared.parseMs, statesMs, renderMs: Math.round(performance.now() - renderStarted) };
  } finally { view.finalize(); }
}

export interface InteractiveChartHandle {
  /** Drawing for the current values. */
  svg(): Promise<string>;
  /** Applies the given control values and returns the recomputed drawing; no network or model involved. */
  set(values: Readonly<Record<string, number | string | boolean>>): Promise<string>;
  close(): void;
}

/** Local recomputation in the browser: same rules, compiler and interpreter as the worker's checks. */
export async function openInteractiveChart(spec: unknown, limits: ChartLimits = DEFAULT_CHART_LIMITS): Promise<InteractiveChartHandle> {
  const prepared = prepareChart('interactive_chart', spec, limits);
  const view = newView(prepared);
  const draw = async (): Promise<string> => safeSvg(await view.runAsync().then(() => view.toSVG()), prepared);
  try { await view.runAsync(); } catch (error) { view.finalize(); throw error; }
  return {
    svg: draw,
    set: async (values) => {
      for (const [name, value] of Object.entries(values)) view.signal(name, value);
      return draw();
    },
    close: () => view.finalize(),
  };
}
