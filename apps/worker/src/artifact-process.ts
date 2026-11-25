import { fork } from 'node:child_process';
import { checkDiagramSource } from '../../../packages/artifacts/src/diagram-source';
import { readLimits } from '../../../packages/instance/src/limits';
import { checkChartRules } from '../../../packages/artifacts/src/chart-rules';
import { artifactChildPath } from '../../../packages/instance/src/capabilities';

export interface ArtifactValidation {
  svg: string;
  states: number;
  parseMs: number;
  renderMs: number;
  nodes?: number;
  edges?: number;
  rows?: number;
  /** Interactive charts: the controls found and the phase times of the sample. */
  controls?: unknown;
  compileMs?: number;
  statesMs?: number;
}
export class ArtifactControlUnavailableError extends Error {}

/**
 * A fresh, resource-limited process per check also ensures a crash cannot poison the next check. With `dataEmbeddedFromSource`
 * the inline values are the copy downloaded from `dataSource`: the limit on rows written by hand no longer applies to them,
 * every other limit does (the caller checks the generator's own rows before embedding).
 */
export function validateStaticArtifactInChild(source: string, type: 'diagram' | 'chart' | 'interactive_chart', options: { dataEmbeddedFromSource?: boolean } = {}): Promise<ArtifactValidation> {
  const configuration = readLimits();
  const limits = configuration.diagram;
  if (type === 'diagram') {
    const checked = checkDiagramSource(source, limits);
    if (!checked.ok) return Promise.reject(new Error(checked.issues.map((issue) => issue.code).join(', ')));
  } else {
    let spec: unknown;
    try { spec = JSON.parse(source); } catch { return Promise.reject(new Error('invalid_chart_json')); }
    const checked = checkChartRules({ kind: type, spec, dataEmbeddedFromSource: options.dataEmbeddedFromSource === true }, configuration.chart);
    if (!checked.ok) return Promise.reject(new Error(checked.issues.map((issue) => issue.code).join(', ')));
  }
  const { promise, resolve, reject } = Promise.withResolvers<ArtifactValidation>();
  const child = fork(artifactChildPath(), [], {
    execArgv: ['--max-old-space-size=256', '--disallow-code-generation-from-strings', '--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let settled = false;
  let ready = false;
  const finish = (error: Error | null, result?: ArtifactValidation) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    child.kill('SIGKILL');
    if (error) reject(error);
    else resolve(result!);
  };
  const timer = setTimeout(() => finish(new Error('Artifact rendering exceeded 15 seconds.')), 15_000);
  child.once('error', (error) => finish(new ArtifactControlUnavailableError(error.message)));
  child.once('exit', () => finish(ready ? new Error('artifact_process_exited') : new ArtifactControlUnavailableError('artifact_control_unavailable')));
  child.on('message', (message: unknown) => {
    if (message && typeof message === 'object' && 'ready' in message && message.ready === true) {
      ready = true;
      const chartLimits = options.dataEmbeddedFromSource ? { ...configuration.chart, maxWrittenRows: configuration.chart.maxRows } : configuration.chart;
      child.send({ source, type, limits, chartLimits, maxCalculatedRows: configuration.chartMaxCalculatedRows }, (error) => { if (error) finish(error); });
    } else if (message && typeof message === 'object' && 'svg' in message && typeof message.svg === 'string' && 'states' in message && typeof message.states === 'number' && 'parseMs' in message && typeof message.parseMs === 'number' && 'renderMs' in message && typeof message.renderMs === 'number') {
      finish(null, message as ArtifactValidation);
    } else {
      finish(new Error(message && typeof message === 'object' && 'error' in message && typeof message.error === 'string' ? message.error : 'Artifact rendering failed.'));
    }
  });
  return promise;
}
