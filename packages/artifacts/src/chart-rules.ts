import { parseExpression } from 'vega-expression';
import { isRecord } from './type-guards';
import { isSliderPosition, sliderPositionCount } from './slider-grid';

/** Longest control name and menu text: the learner's choice travels in a `ChartControlValues` command with these limits. */
export const MAX_CONTROL_NAME_LENGTH = 100;
export const MAX_MENU_TEXT_LENGTH = 200;

/**
 * Static allowlist for a Vega-Lite specification written by the generator (Tutor spec,
 * «Grafici Vega-Lite: elenco di permessi»). What is not listed is refused. Compiling and
 * running the chart on sampled states is a separate, isolated check.
 */

export type ChartIssueCode =
  | 'not_an_object'
  | 'forbidden_property'
  | 'external_address'
  | 'controls_count'
  | 'control_not_allowed'
  | 'slider_invalid'
  | 'menu_invalid'
  | 'data_not_inline'
  | 'data_too_large'
  | 'mark_not_allowed'
  | 'transform_not_allowed'
  | 'transform_too_heavy'
  | 'expression_invalid'
  | 'function_not_allowed'
  | 'regex_not_allowed';

export interface ChartIssue {
  readonly code: ChartIssueCode;
  /** JSON path of the offending value, e.g. `layer[1].transform[0]`. */
  readonly path: string;
  readonly message: string;
}

export type SliderControl = {
  readonly kind: 'slider';
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly initial: number;
};
export type MenuControl = {
  readonly kind: 'menu';
  readonly name: string;
  readonly options: ReadonlyArray<number | string | boolean>;
  readonly initial: number | string | boolean;
};
export type ChartControl = SliderControl | MenuControl;

export type ChartRulesCheck =
  | { readonly ok: true; readonly controls: readonly ChartControl[] }
  | { readonly ok: false; readonly issues: readonly ChartIssue[] };

export interface ChartLimits {
  readonly maxControls: number;
  readonly maxSliderPositions: number;
  readonly minMenuOptions: number;
  readonly maxMenuOptions: number;
  /** Rows the generator may write by hand. */
  readonly maxWrittenRows: number;
  /** Rows overall, including the copy embedded from `dataSource`. */
  readonly maxRows: number;
  readonly maxSequencePoints: number;
  readonly maxInlineBytes: number;
  readonly maxDensitySteps: number;
  readonly minQuantileStep: number;
  readonly maxBins: number;
}

export const DEFAULT_CHART_LIMITS: ChartLimits = {
  maxControls: 3,
  maxSliderPositions: 1_000,
  minMenuOptions: 2,
  maxMenuOptions: 6,
  maxWrittenRows: 500,
  maxRows: 20_000,
  maxSequencePoints: 1_000,
  maxInlineBytes: 1_000_000,
  maxDensitySteps: 200,
  minQuantileStep: 0.01,
  maxBins: 100,
};

/**
 * For a chart the worker already checked against the instance limits (`config/limits.json`): the browser keeps every rule of
 * content and safety but never refuses a chart for its size or count, so it cannot disagree with the limits the server applied.
 */
export const CHECKED_CHART_LIMITS: ChartLimits = {
  maxControls: Number.MAX_SAFE_INTEGER,
  maxSliderPositions: Number.MAX_SAFE_INTEGER,
  minMenuOptions: 0,
  maxMenuOptions: Number.MAX_SAFE_INTEGER,
  maxWrittenRows: Number.MAX_SAFE_INTEGER,
  maxRows: Number.MAX_SAFE_INTEGER,
  maxSequencePoints: Number.MAX_SAFE_INTEGER,
  maxInlineBytes: Number.MAX_SAFE_INTEGER,
  maxDensitySteps: Number.MAX_SAFE_INTEGER,
  minQuantileStep: Number.MIN_VALUE,
  maxBins: Number.MAX_SAFE_INTEGER,
};

export interface ChartRulesInput {
  /** `chart`: fixed, no controls. `interactive_chart`: 1 to `maxControls` sliders or menus. */
  readonly kind: 'chart' | 'interactive_chart';
  readonly spec: unknown;
  /** The inline values are the copy the worker downloaded from `dataSource`, not rows written by the generator. */
  readonly dataEmbeddedFromSource?: boolean;
}

const ALLOWED_TRANSFORMS = [
  'calculate', 'filter', 'aggregate', 'bin', 'timeUnit', 'fold', 'joinaggregate', 'window', 'stack', 'density', 'regression', 'loess', 'quantile', 'impute', 'extent',
] as const;
const KNOWN_FORBIDDEN_TRANSFORMS = ['sample', 'flatten', 'pivot', 'lookup'] as const;
/** The official Vega-Lite schema address, any version: the only address a specification may hold, and only as its root `$schema`. */
const VEGA_LITE_SCHEMA = /^https:\/\/vega\.github\.io\/schema\/vega-lite\/v\d+(?:\.\d+){0,2}\.json$/;

const ALLOWED_MARKS: Record<string, true> = {
  arc: true, area: true, bar: true, boxplot: true, circle: true, errorband: true, errorbar: true, line: true,
  point: true, rect: true, rule: true, square: true, text: true, tick: true, trail: true,
};

function names(list: string): Record<string, true> {
  return Object.fromEntries(list.split(/\s+/).filter(Boolean).map((name) => [name, true as const]));
}

/** Functions the generator may write in an expression. */
export const GENERATOR_FUNCTIONS: Readonly<Record<string, true>> = names(`
  abs ceil floor round sqrt exp log pow min max clamp hypot sin cos tan asin acos atan atan2
  densityNormal cumulativeNormal quantileNormal densityLogNormal cumulativeLogNormal quantileLogNormal
  densityUniform cumulativeUniform quantileUniform
  if isFinite isNaN isNumber isString isBoolean isDate isDefined isValid
  toNumber toString toBoolean toDate parseFloat parseInt
  length lower upper substring trim pad truncate indexof lastindexof join slice replace format timeFormat utcFormat
  datetime year quarter month date day dayofyear week hours minutes seconds milliseconds time
  utc utcyear utcquarter utcmonth utcdate utcday utcdayofyear utcweek utchours utcminutes utcseconds utcmilliseconds
  extent span inrange peek reverse
`);

/** Functions accepted in the compiled Vega specification: the generator's plus those the compiler emits. */
export const COMPILED_FUNCTIONS: Readonly<Record<string, true>> = { ...GENERATOR_FUNCTIONS, timeUnitSpecifier: true, isArray: true, bandwidth: true };

type ExpressionNode = { readonly type: string; readonly [key: string]: unknown };

/**
 * Checks one Vega expression against a closed function list. Method calls, regular
 * expression literals and `replace` with a non-string pattern are refused.
 */
export function checkExpression(expression: string, allowed: Readonly<Record<string, true>> = GENERATOR_FUNCTIONS): ReadonlyArray<{ code: 'expression_invalid' | 'function_not_allowed' | 'regex_not_allowed'; message: string }> {
  let root: ExpressionNode;
  try {
    root = parseExpression(expression) as unknown as ExpressionNode;
  } catch (cause) {
    return [{ code: 'expression_invalid', message: `Espressione non valida: ${cause instanceof Error ? cause.message : String(cause)}` }];
  }
  const found: Array<{ code: 'function_not_allowed' | 'regex_not_allowed'; message: string }> = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const node = value as ExpressionNode;
    if (node.type === 'Literal' && node.regex !== undefined) {
      found.push({ code: 'regex_not_allowed', message: 'Le espressioni regolari non sono ammesse.' });
      return;
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee as ExpressionNode;
      if (callee.type !== 'Identifier') {
        found.push({ code: 'function_not_allowed', message: 'Le chiamate a metodi non sono ammesse: usa le funzioni dell’elenco.' });
      } else if (allowed[String(callee.name)] !== true) {
        found.push({ code: 'function_not_allowed', message: `La funzione «${String(callee.name)}» non è ammessa.` });
      } else if (callee.name === 'replace') {
        const pattern = (node.arguments as readonly ExpressionNode[])[1];
        if (pattern?.type !== 'Literal' || typeof pattern.value !== 'string') {
          found.push({ code: 'regex_not_allowed', message: '`replace` accetta solo un testo letterale come secondo argomento.' });
        }
      }
      visit(node.arguments);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key !== 'type') visit(child);
    }
  };
  visit(root);
  return found;
}

function readControl(param: unknown, path: string, limits: ChartLimits, issues: ChartIssue[]): ChartControl | undefined {
  const refuse = (code: ChartIssueCode, message: string): undefined => {
    issues.push({ code, path, message });
    return undefined;
  };
  if (!isRecord(param) || typeof param.name !== 'string' || param.name === '' || param.name.length > MAX_CONTROL_NAME_LENGTH) {
    return refuse('control_not_allowed', `Ogni parametro ha un nome (al massimo ${MAX_CONTROL_NAME_LENGTH} caratteri) e un controllo slider o menu.`);
  }
  const extra = Object.keys(param).filter((key) => key !== 'name' && key !== 'value' && key !== 'bind');
  if (extra.length > 0) {
    return refuse('control_not_allowed', `Proprietà non ammesse nel parametro «${param.name}»: ${extra.join(', ')}. Selezioni, espressioni e legami alle scale sono esclusi.`);
  }
  const bind = param.bind;
  if (!isRecord(bind)) return refuse('control_not_allowed', `Il parametro «${param.name}» deve avere uno slider (range) o un menu (select).`);
  if (bind.input === 'range') {
    const { min, max, step } = bind;
    const value = param.value;
    if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max) || min >= max) {
      return refuse('slider_invalid', `Lo slider «${param.name}» richiede minimo e massimo finiti con minimo < massimo.`);
    }
    if (typeof step !== 'number' || !Number.isFinite(step) || step <= 0) {
      return refuse('slider_invalid', `Lo slider «${param.name}» richiede un passo positivo.`);
    }
    if (sliderPositionCount({ min, max, step }) > limits.maxSliderPositions) {
      return refuse('slider_invalid', `Lo slider «${param.name}» supera ${limits.maxSliderPositions} posizioni.`);
    }
    if (!isSliderPosition({ min, max, step }, value)) {
      return refuse('slider_invalid', `Il valore iniziale dello slider «${param.name}» deve essere una delle sue posizioni: minimo più un multiplo del passo, fra minimo e massimo.`);
    }
    return { kind: 'slider', name: param.name, min, max, step, initial: value };
  }
  if (bind.input === 'select') {
    const options = bind.options;
    if (!Array.isArray(options) || options.length < limits.minMenuOptions || options.length > limits.maxMenuOptions) {
      return refuse('menu_invalid', `Il menu «${param.name}» richiede da ${limits.minMenuOptions} a ${limits.maxMenuOptions} valori.`);
    }
    const simple = options.every((option) => (typeof option === 'string' && option.length <= MAX_MENU_TEXT_LENGTH) || typeof option === 'boolean' || (typeof option === 'number' && Number.isFinite(option)));
    if (!simple || new Set(options).size !== options.length) {
      return refuse('menu_invalid', `Il menu «${param.name}» ammette solo valori semplici e distinti (numero, stringa di al massimo ${MAX_MENU_TEXT_LENGTH} caratteri, booleano).`);
    }
    const value = param.value as number | string | boolean;
    if (!options.includes(value)) return refuse('menu_invalid', `Il valore iniziale del menu «${param.name}» deve essere una delle opzioni.`);
    return { kind: 'menu', name: param.name, options: options as ReadonlyArray<number | string | boolean>, initial: value };
  }
  return refuse('control_not_allowed', `Il controllo «${String(bind.input)}» non è ammesso: solo slider (range) e menu (select).`);
}

/** Applies the allowlist to a generator-written Vega-Lite specification. */
export function checkChartRules(input: ChartRulesInput, limits: ChartLimits = DEFAULT_CHART_LIMITS): ChartRulesCheck {
  const { spec } = input;
  if (!isRecord(spec)) return { ok: false, issues: [{ code: 'not_an_object', path: '', message: 'La specifica deve essere un oggetto Vega-Lite.' }] };
  const issues: ChartIssue[] = [];
  const controls: ChartControl[] = [];
  let rows = 0;
  let writtenRows = 0;

  if (new TextEncoder().encode(JSON.stringify(spec)).byteLength > limits.maxInlineBytes) {
    issues.push({ code: 'data_too_large', path: '', message: `La specifica supera ${limits.maxInlineBytes} byte con i dati incorporati.` });
  }

  const expression = (text: string, path: string) => {
    for (const problem of checkExpression(text)) issues.push({ ...problem, path });
  };

  const checkData = (data: unknown, path: string) => {
    if (!isRecord(data)) {
      issues.push({ code: 'data_not_inline', path, message: 'I dati devono essere valori inline o un generatore `sequence`.' });
      return;
    }
    const sources = ['values', 'sequence'].filter((key) => key in data);
    const other = Object.keys(data).filter((key) => key !== 'values' && key !== 'sequence' && key !== 'format' && key !== 'name');
    if (sources.length !== 1 || other.length > 0) {
      issues.push({ code: 'data_not_inline', path, message: 'I dati devono essere valori inline o un generatore `sequence`: niente `url` né altre sorgenti.' });
      return;
    }
    if ('values' in data) {
      if (!Array.isArray(data.values)) {
        issues.push({ code: 'data_not_inline', path: `${path}.values`, message: 'I valori inline devono essere un elenco di righe.' });
        return;
      }
      rows += data.values.length;
      writtenRows += data.values.length;
      return;
    }
    const sequence = data.sequence;
    const points = isRecord(sequence) && typeof sequence.start === 'number' && typeof sequence.stop === 'number'
      ? Math.ceil((sequence.stop - sequence.start) / (typeof sequence.step === 'number' ? sequence.step : 1))
      : Number.NaN;
    if (!Number.isFinite(points) || points < 0 || points > limits.maxSequencePoints) {
      issues.push({ code: 'data_too_large', path: `${path}.sequence`, message: `Il generatore sequence deve produrre al massimo ${limits.maxSequencePoints} punti finiti.` });
    } else {
      rows += points;
    }
  };

  const checkTransform = (transform: unknown, path: string) => {
    if (!isRecord(transform)) {
      issues.push({ code: 'transform_not_allowed', path, message: 'Trasformazione non riconosciuta.' });
      return;
    }
    const forbidden = KNOWN_FORBIDDEN_TRANSFORMS.find((key) => key in transform);
    const kind = ALLOWED_TRANSFORMS.find((key) => key in transform);
    if (forbidden || !kind) {
      issues.push({
        code: 'transform_not_allowed',
        path,
        message: forbidden ? `La trasformazione «${forbidden}» non è ammessa.` : `Trasformazione non ammessa: ${Object.keys(transform).join(', ')}.`,
      });
      return;
    }
    if (kind === 'density') {
      const heavy = ['steps', 'minsteps', 'maxsteps'].some((key) => typeof transform[key] === 'number' && (transform[key] as number) > limits.maxDensitySteps);
      if (heavy) issues.push({ code: 'transform_too_heavy', path, message: `density ammette al massimo ${limits.maxDensitySteps} passi.` });
    }
    if (kind === 'quantile' && typeof transform.step === 'number' && transform.step < limits.minQuantileStep) {
      issues.push({ code: 'transform_too_heavy', path, message: `quantile richiede un passo di almeno ${limits.minQuantileStep}.` });
    }
    if (kind === 'quantile' && Array.isArray(transform.probs) && transform.probs.length > Math.round(1 / limits.minQuantileStep)) {
      issues.push({ code: 'transform_too_heavy', path, message: 'quantile ha troppe probabilità.' });
    }
    // Confidence-interval operators bootstrap with randomness.
    for (const key of ['aggregate', 'joinaggregate', 'window']) {
      if (!Array.isArray(transform[key])) continue;
      const allowed = new Set('count valid missing distinct sum product mean average variance variancep stdev stdevp stderr median q1 q3 min max argmin argmax values row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value prev_value next_value'.split(' '));
      for (const operation of transform[key]) if (!isRecord(operation) || typeof operation.op !== 'string' || !allowed.has(operation.op)) issues.push({ code: 'transform_not_allowed', path, message: 'Operazione aggregata o window non ammessa.' });
    }
  };

  const walk = (value: unknown, path: string, key: string): void => {
    if (typeof value === 'string') {
      if (key === 'calculate' || key === 'expr' || key === 'filter' || key === 'test' || key.endsWith('Expr')) expression(value, path);
      if (/^\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(value) || /^\s*(?:data|javascript|file|blob):/i.test(value)) {
        issues.push({ code: 'external_address', path, message: 'La specifica non può contenere indirizzi: i dati esterni passano solo da `dataSource`.' });
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (key === 'transform') checkTransform(item, `${path}[${index}]`);
        walk(item, `${path}[${index}]`, key === 'transform' ? '' : key);
      });
      return;
    }
    if (!isRecord(value)) return;
    for (const [name, child] of Object.entries(value)) {
      const at = path === '' ? name : `${path}.${name}`;
      // The root's standard declaration of the Vega-Lite version: metadata the renderer never fetches, which models write by habit.
      if (path === '' && name === '$schema' && typeof child === 'string' && VEGA_LITE_SCHEMA.test(child)) continue;
      if ((name === 'aggregate' && typeof child === 'string' || name === 'op') && (child === 'ci0' || child === 'ci1')) issues.push({ code: 'transform_not_allowed', path: at, message: 'Gli intervalli bootstrap casuali non sono ammessi.' });
      if (name === 'tooltip' && child !== null && child !== false) {
        const textTooltip = (tooltip: unknown): boolean => {
          if (typeof tooltip === 'string') return true;
          if (!isRecord(tooltip) || typeof tooltip.field !== 'string') return false;
          const field = tooltip.field;
          const hasObject = (node: unknown): boolean => {
            if (Array.isArray(node)) return node.some(hasObject);
            if (!isRecord(node)) return false;
            if (isRecord(node.data) && Array.isArray(node.data.values) && node.data.values.some((row) => isRecord(row) && row[field] !== null && typeof row[field] === 'object')) return true;
            return Object.entries(node).some(([key, value]) => key !== 'data' && hasObject(value));
          };
          return !hasObject(spec);
        };
        if (!(Array.isArray(child) ? child.every(textTooltip) : textTooltip(child))) issues.push({ code: 'forbidden_property', path: at, message: 'Tooltip ammessi soltanto come testo, mai oggetti o contenuti automatici.' });
      }
      if (name === 'config' || name === 'usermeta' || name === 'href' || name === 'url' || name === 'datasets') {
        issues.push({ code: name === 'url' || name === 'href' ? 'external_address' : 'forbidden_property', path: at, message: `La proprietà «${name}» non è ammessa.` });
        continue;
      }
      if (name === 'data') {
        checkData(child, at);
        continue; // Row contents are data, not specification.
      }
      if (name === 'params') {
        if (path !== '') {
          issues.push({ code: 'control_not_allowed', path: at, message: 'I parametri sono ammessi solo al livello principale del grafico.' });
        } else if (Array.isArray(child)) {
          child.forEach((param, index) => {
            const control = readControl(param, `params[${index}]`, limits, issues);
            if (control) controls.push(control);
          });
        } else {
          issues.push({ code: 'control_not_allowed', path: at, message: '`params` deve essere un elenco.' });
        }
        continue;
      }
      if (name === 'mark') {
        const type = typeof child === 'string' ? child : isRecord(child) ? child.type : undefined;
        if (typeof type !== 'string' || ALLOWED_MARKS[type] !== true) {
          issues.push({ code: 'mark_not_allowed', path: at, message: `Il mark «${String(type)}» non è ammesso.` });
        }
        if ((type === 'errorband' || type === 'errorbar') && (!isRecord(child) || !['stderr', 'stdev', 'iqr'].includes(String(child.extent)))) issues.push({ code: 'mark_not_allowed', path: at, message: 'Le bande di errore richiedono extent deterministico: stderr, stdev o iqr.' });
      }
      if (name === 'bin' && isRecord(child)) {
        if (typeof child.maxbins === 'number' && child.maxbins > limits.maxBins) {
          issues.push({ code: 'transform_too_heavy', path: at, message: `bin ammette al massimo ${limits.maxBins} intervalli.` });
        }
        if (isRecord(child.extent) && 'param' in child.extent) {
          issues.push({ code: 'control_not_allowed', path: at, message: 'Il legame di bin a una selezione non è ammesso.' });
        }
      }
      if (name === 'filter' && isRecord(child) && 'param' in child) {
        issues.push({ code: 'control_not_allowed', path: at, message: 'I filtri su selezioni non sono ammessi: usa il valore del parametro in un’espressione.' });
      }
      walk(child, at, name);
    }
  };
  walk(spec, '', '');

  if (input.dataEmbeddedFromSource !== true && writtenRows > limits.maxWrittenRows) issues.push({ code: 'data_too_large', path: 'data', message: `Al massimo ${limits.maxWrittenRows} righe scritte a mano in tutto.` });
  if (rows > limits.maxRows) issues.push({ code: 'data_too_large', path: 'data', message: `Al massimo ${limits.maxRows} righe in tutto.` });
  const names = controls.map((control) => control.name);
  if (new Set(names).size !== names.length) issues.push({ code: 'control_not_allowed', path: 'params', message: 'I nomi dei parametri devono essere distinti.' });
  const declared = Array.isArray(spec.params) ? spec.params.length : 0;
  if (input.kind === 'chart' ? declared !== 0 : declared < 1 || declared > limits.maxControls) {
    issues.push({
      code: 'controls_count',
      path: 'params',
      message: input.kind === 'chart' ? 'Un grafico fisso non ha slider né menu.' : `Un grafico interattivo ha da 1 a ${limits.maxControls} slider o menu.`,
    });
  }
  return issues.length === 0 ? { ok: true, controls } : { ok: false, issues };
}
