import { compile, type TopLevelSpec } from 'vega-lite';
import { parse, View, type Spec } from 'vega';
import { expressionInterpreter } from 'vega-interpreter';
import { checkChartRules, checkExpression, COMPILED_FUNCTIONS, DEFAULT_CHART_LIMITS, type ChartLimits } from './chart-rules';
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

export async function validateFixedChart(spec: unknown, limits: ChartLimits = DEFAULT_CHART_LIMITS, maxCalculatedRows = 50_000): Promise<{ svg: string; states: number; rows: number; parseMs: number; renderMs: number }> {
  const started = performance.now();
  const checked = checkChartRules({ kind: 'chart', spec }, limits);
  if (!checked.ok) throw new Error(checked.issues[0]!.code + ': ' + checked.issues[0]!.message);
  const warnings: unknown[] = [];
  const logger = { level: () => 0, error: (...args: unknown[]) => { warnings.push(args); }, warn: (...args: unknown[]) => { warnings.push(args); }, info: () => {}, debug: () => {} };
  // No generator-owned style or configuration; output dimensions are Mentat's.
  const compiled = compile({ ...(spec as TopLevelSpec), width: 280, height: 180, config: { view: { stroke: null }, font: 'sans-serif' } } as TopLevelSpec, { logger: logger as never }).spec;
  checkCompiledChart(compiled);
  // Compound boxplots add object tooltips even with encoding.tooltip=null.
  if (!hasRequestedTooltip(spec)) removeAutomaticTooltips(compiled);
  if (warnings.length) throw new Error('vega_warning: ' + JSON.stringify(warnings));
  const runtime = parse(compiled as Spec, undefined, { ast: true });
  const parsedAt = performance.now();
  const view = new View(runtime, { renderer: 'none', loader: refusingLoader, expr: expressionInterpreter });
  view.logger(logger as never);
  try {
    await view.runAsync();
    if (warnings.length) throw new Error('vega_warning: ' + JSON.stringify(warnings));
    let rows = 0;
    const finite = (value: unknown): void => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non_finite_data');
      if (Array.isArray(value)) { for (const child of value) finite(child); }
      else if (isRecord(value)) { for (const child of Object.values(value)) finite(child); }
    };
    const datasetNames = new Set<string>();
    const declaredDatasets = (node: unknown): void => {
      if (Array.isArray(node)) { for (const child of node) declaredDatasets(child); return; }
      if (!isRecord(node)) return;
      if (Array.isArray(node.data)) for (const data of node.data) if (isRecord(data) && typeof data.name === 'string') datasetNames.add(data.name);
      for (const [key, child] of Object.entries(node)) if (key !== 'values') declaredDatasets(child);
    };
    declaredDatasets(compiled);
    // getState's documented predicate visits datasets in every nested mark context.
    view.getState({ recurse: true, data: (name, dataset: unknown) => {
      if (typeof name === 'string' && datasetNames.has(name) && isRecord(dataset) && isRecord(dataset.values) && Array.isArray(dataset.values.value)) {
        const values = dataset.values.value;
        if (values.length > maxCalculatedRows) throw new Error('too_many_calculated_rows');
        rows += values.length;
        finite(values);
      }
      return false;
    } });
    let visible = 0;
    const geometry = ['x', 'y', 'x2', 'y2', 'width', 'height', 'size', 'angle', 'radius', 'innerRadius', 'outerRadius', 'startAngle', 'endAngle', 'opacity'];
    const walk = (value: unknown): void => {
      if (!isRecord(value)) return;
      if (value.role === 'mark' && Array.isArray(value.items)) {
        for (const item of value.items) {
          if (!isRecord(item) || item.defined === false) continue;
          for (const key of geometry) if (typeof item[key] === 'number' && !Number.isFinite(item[key])) throw new Error('non_finite_geometry');
          if (item.opacity !== 0 && item.fillOpacity !== 0 && item.strokeOpacity !== 0 && (value.marktype !== 'rect' || (Number(item.width) > 0 && Number(item.height) > 0))) visible++;
          if (item.tooltip !== undefined && item.tooltip !== null && typeof item.tooltip !== 'string') throw new Error('non_text_tooltip');
        }
      }
      if (Array.isArray(value.items)) for (const item of value.items) walk(item);
    };
    // Vega's Scene declaration omits the root property returned by scenegraph().
    const scene: unknown = view.scenegraph();
    if (isRecord(scene)) walk(scene.root);
    if (!visible) throw new Error('no_visible_marks');
    const svg = await view.toSVG();
    if (warnings.length) throw new Error('vega_warning: ' + JSON.stringify(warnings));
    if (/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(svg)) throw new Error('unsafe_svg');
    return { svg, states: 1, rows, parseMs: Math.round(parsedAt - started), renderMs: Math.round(performance.now() - parsedAt) };
  } finally { view.finalize(); }
}
