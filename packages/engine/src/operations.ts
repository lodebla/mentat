/**
 * Observational operations measures (Iterazione continua, «Misure operative osservative»): how a set of waits is summarised and how a
 * recorded artifact check is read. Nothing here compares a value with a limit, raises an alarm or penalises anyone.
 */

export interface LatencySummary {
  readonly median: number | null;
  readonly p95: number | null;
  readonly sampleSize: number;
}

/** Median and nearest-rank 95th percentile of the observed waits, in milliseconds; without observations both are null, never zero. */
export function summariseLatency(values: readonly number[]): LatencySummary {
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((left, right) => left - right);
  if (sorted.length === 0) return { median: null, p95: null, sampleSize: 0 };
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return { median, p95: sorted[Math.ceil(0.95 * sorted.length) - 1]!, sampleSize: sorted.length };
}

const CODE = /^[a-z][a-z0-9_]*$/;

/**
 * A reason as the diagnostics show it: a technical code (`quota_exhausted`, `limit_reached`, the code before a `:` detail), or `technical_error`
 * for a free text, which may quote a provider message, a repository path or the learner and never reaches the view.
 */
export function operationalCode(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined || reason === '') return null;
  const code = reason.split(':', 1)[0]!.trim();
  return CODE.test(code) ? code : 'technical_error';
}

export interface ArtifactCheckReading {
  readonly attempt: number;
  readonly type: string;
  readonly dataBytes: number;
  readonly stateCount: number;
  readonly phaseMs: Readonly<Record<string, number>>;
  readonly totalMs: number;
  readonly outcome: 'accepted' | 'discarded';
  readonly discardRule: string | null;
}

const PHASES = [['compileMs', 'compile'], ['parseMs', 'parse'], ['statesMs', 'states'], ['renderMs', 'render'], ['validationMs', 'validation']] as const;
const count = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * One check of a generated artifact, from the measurement the worker stored for an attempt (T06, T08): type, size of the data, number of
 * states, time of each phase and in total, outcome and the rule that discarded it. A measurement of an attempt whose output never reached
 * the controls (a provider failure) is not a check.
 */
export function artifactCheckOf(measurement: unknown, artifactType: string): ArtifactCheckReading | null {
  if (measurement === null || typeof measurement !== 'object' || Array.isArray(measurement)) return null;
  const entry = measurement as Record<string, unknown>;
  const dataBytes = count(entry.bytes) ?? 0;
  const validationMs = count(entry.validationMs) ?? 0;
  if (dataBytes === 0 && validationMs === 0) return null;
  const phaseMs: Record<string, number> = {};
  for (const [field, phase] of PHASES) {
    const value = count(entry[field]);
    if (value !== null) phaseMs[phase] = value;
  }
  const accepted = entry.outcome === 'accepted';
  return {
    attempt: count(entry.attempt) ?? 1,
    type: typeof entry.type === 'string' ? entry.type : artifactType,
    dataBytes,
    stateCount: count(entry.states) ?? 0,
    phaseMs,
    totalMs: count(entry.totalMs) ?? 0,
    outcome: accepted ? 'accepted' : 'discarded',
    discardRule: accepted ? null : operationalCode(typeof entry.rule === 'string' ? entry.rule : null) ?? 'technical_error',
  };
}
