import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CHART_LIMITS, type ChartLimits } from '../../artifacts/src/chart-rules';

export interface InstanceLimits {
  /** Longest pause between two events of a provider stream. */
  modelSilenceMs: number;
  /** Longest wait for the first content (text, thinking or tool-call delta) of a provider invocation (L3POOL). */
  modelFirstContentMs: number;
  /** Longest duration of one provider invocation of `invokePiAi`, however steadily it streams (L3POOL). */
  modelTotalMs: number;
  /** Seconds between two fetches of a worker loop of the exercise preparation queues, pg-boss's default (2); lowered only by tests. */
  preparationPollingIntervalSeconds: number;
  repositorySilenceMs: number;
  repositoryMaxFiles: number;
  repositoryMaxTextBytes: number;
  repositoryMaxTransferBytes: number;
  roadmapRestarts: number;
  tutorCorrections: number;
  tutorPartialSaveMs: number;
  /** Conversation entries not yet covered by a summary beyond which the Tutor context is compacted. */
  compactionThresholdEntries: number;
  /** Days back from now in which the «Riformula» choices are counted and passed to the Tutor. */
  rephraseWindowDays: number;
  /** The Tutor's history tools: results per call (default and ceiling), characters of a search excerpt and entries per read. */
  history: { listSessionsDefault: number; listSessionsMax: number; searchDefault: number; searchMax: number; excerptCharacters: number; readDefault: number; readMax: number };
  workerConcurrency: number;
  workerInteractiveReserved: number;
  diagram: { maxCharacters: number; maxNodes: number; maxEdges: number; maxLabelCharacters: number; maxMessages: number };
  chart: ChartLimits;
  chartMaxCalculatedRows: number;
  /** Text attachments, separate from the repository limits. */
  attachments: { maxFileBytes: number; maxFilesPerMessage: number; maxActiveProjectBytes: number; restoreWindowDays: number };
  /** Initial, not calibrated thresholds of the pool diagnostics (tester view): a signal is a reading, never a retirement. */
  poolSignals: { minEvidence: number; minGapPoints: number; minRequestedOpenings: number };
  /** Hours without effective study beyond which a pause is significant (exactly at the threshold it is not), measured in UTC. */
  significantPauseHours: number;
  /** V09: days after a return's graded sample over which the other reviews of its concept are spread, within each day's budget. */
  reentryHorizonDays: number;
  /** I19: an answer delivered within this share of the item's estimated duration is «fast» in the tester comparison of easy answers (a reading, never a rating). */
  fastAnswerDurationFactor: number;
  /** I19: the «fast» limit in seconds for an item without an estimated duration, declared as a fallback on each observation that uses it. */
  fastAnswerSeconds: number;
  /**
   * Review reminders: at most `maxPerDay` per local day, stopped after `stopAfterUnanswered` sends without study in between, tried
   * again `retryAfterFailureMinutes` after a handover that certainly failed.
   */
  reminders: { maxPerDay: number; stopAfterUnanswered: number; retryAfterFailureMinutes: number };
  /** Seconds between two runs of the periodic Content telemetry work of the worker (preparation, then sending). */
  contentTelemetryIntervalSeconds: number;
  /** Seconds between two runs of the periodic Quality telemetry work of the worker (aggregation, then sending). */
  qualityTelemetryIntervalSeconds: number;
  /** Distinct learners below which no Quality group leaves (it waits for a later report); 5 by default, to be confirmed. */
  qualityMinimumLearners: number;
  /** Facts the Quality work reads per kind and step (1000 by default); lowered only by tests. */
  qualityReadBatch: number;
  /** F22: days the personal export stays downloadable after completion (7 initially); its file is then erased. */
  dataExportLinkDays: number;
  /** I17: graded reference cases below which a Reviewer calibration is «not evaluable» (30 by default, initial and not calibrated). */
  reviewerCalibrationMinimumCases: number;
  /** F23: days an account deletion can still be cancelled before the account is removed (7 initially, §16.10). */
  accountDeletionGraceDays: number;
  /** F23: wrong passwords per account in a deletion request with a session in 15 minutes (5). */
  accountDeletionPasswordAttempts: number;
  /** I21: minutes an armed QA simulation waits for an invocation before it is disarmed. */
  providerSimulationMinutes: number;
  /** I23: USD the learner model of one nightly run of the simulated learners may spend; once reached, no further scenario starts (2). */
  simulatedLearnersSpendCapUsd: number;
}

/** Reads and checks the resource limits; any error names the file (F25: an invalid configuration is a clear fatal error). */
export function readLimits(path: string | URL = process.env.MENTAT_LIMITS_FILE || new URL('../../../config/limits.json', import.meta.url)): InstanceLimits {
  try {
    return parseLimits(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`Invalid configuration file ${path instanceof URL ? fileURLToPath(path) : path}: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

function parseLimits(value: unknown): InstanceLimits {
  if (!value || typeof value !== 'object') throw new Error('Invalid resource limits.');
  const limits = value as Record<string, unknown>;
  limits.repositoryMaxTransferBytes ??= 1_000_000_000;
  limits.tutorCorrections ??= 3;
  limits.tutorPartialSaveMs ??= 1000;
  limits.compactionThresholdEntries ??= 60;
  limits.rephraseWindowDays ??= 30;
  limits.history = { listSessionsDefault: 10, listSessionsMax: 50, searchDefault: 10, searchMax: 50, excerptCharacters: 300, readDefault: 20, readMax: 100, ...(limits.history && typeof limits.history === 'object' ? limits.history : {}) };
  if (Object.values(limits.history as object).some((value) => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid history limits.');
  const history = limits.history as InstanceLimits['history'];
  if (history.listSessionsDefault > history.listSessionsMax || history.searchDefault > history.searchMax || history.readDefault > history.readMax) throw new Error('Invalid history limits: a default exceeds its ceiling.');
  limits.diagram ??= { maxCharacters: 5000, maxNodes: 40, maxEdges: 60, maxLabelCharacters: 80, maxMessages: 30 };
  if (!limits.diagram || typeof limits.diagram !== 'object' || Object.values(limits.diagram).some((value) => !Number.isSafeInteger(value) || (value as number) < 1)) throw new Error('Invalid diagram limits.');
  limits.chart = { ...DEFAULT_CHART_LIMITS, ...(limits.chart && typeof limits.chart === 'object' ? limits.chart : {}) };
  limits.chartMaxCalculatedRows ??= 50_000;
  if (Object.values(limits.chart as object).some((value) => !Number.isFinite(value) || value <= 0) || !Number.isSafeInteger(limits.chartMaxCalculatedRows) || (limits.chartMaxCalculatedRows as number) < 1) throw new Error('Invalid chart limits.');
  limits.attachments = { maxFileBytes: 1_000_000, maxFilesPerMessage: 10, maxActiveProjectBytes: 20_000_000, restoreWindowDays: 30, ...(limits.attachments && typeof limits.attachments === 'object' ? limits.attachments : {}) };
  if (Object.values(limits.attachments as object).some((value) => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid attachment limits.');
  limits.poolSignals = { minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2, ...(limits.poolSignals && typeof limits.poolSignals === 'object' ? limits.poolSignals : {}) };
  const signals = limits.poolSignals as InstanceLimits['poolSignals'];
  if (!Number.isSafeInteger(signals.minEvidence) || signals.minEvidence < 1 || !Number.isSafeInteger(signals.minRequestedOpenings) || signals.minRequestedOpenings < 1
    || !Number.isFinite(signals.minGapPoints) || signals.minGapPoints < 0 || signals.minGapPoints > 100) throw new Error('Invalid pool signal thresholds.');
  limits.significantPauseHours ??= 48;
  if (!Number.isFinite(limits.significantPauseHours) || (limits.significantPauseHours as number) <= 0) throw new Error('Invalid resource limit: significantPauseHours.');
  limits.reentryHorizonDays ??= 7;
  if (!Number.isSafeInteger(limits.reentryHorizonDays) || (limits.reentryHorizonDays as number) < 1) throw new Error('Invalid resource limit: reentryHorizonDays.');
  limits.fastAnswerDurationFactor ??= 0.5;
  limits.fastAnswerSeconds ??= 30;
  for (const key of ['fastAnswerDurationFactor', 'fastAnswerSeconds']) {
    if (!Number.isFinite(limits[key]) || (limits[key] as number) <= 0) throw new Error(`Invalid resource limit: ${key}.`);
  }
  limits.reminders = { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 15, ...(limits.reminders && typeof limits.reminders === 'object' ? limits.reminders : {}) };
  if (Object.values(limits.reminders as object).some((value) => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid reminder limits.');
  if (!Number.isSafeInteger(limits.compactionThresholdEntries) || (limits.compactionThresholdEntries as number) < 2) throw new Error('Invalid resource limit: compactionThresholdEntries.');
  if (!Number.isSafeInteger(limits.rephraseWindowDays) || (limits.rephraseWindowDays as number) < 1) throw new Error('Invalid resource limit: rephraseWindowDays.');
  limits.contentTelemetryIntervalSeconds ??= 300;
  limits.qualityTelemetryIntervalSeconds ??= 300;
  limits.qualityMinimumLearners ??= 5;
  limits.qualityReadBatch ??= 1000;
  limits.dataExportLinkDays ??= 7;
  limits.reviewerCalibrationMinimumCases ??= 30;
  limits.accountDeletionGraceDays ??= 7;
  limits.accountDeletionPasswordAttempts ??= 5;
  limits.providerSimulationMinutes ??= 15;
  limits.simulatedLearnersSpendCapUsd ??= 2;
  limits.modelFirstContentMs ??= 90_000;
  limits.modelTotalMs ??= 180_000;
  limits.preparationPollingIntervalSeconds ??= 2;
  if (!Number.isFinite(limits.preparationPollingIntervalSeconds) || (limits.preparationPollingIntervalSeconds as number) < 0.5) throw new Error('Invalid resource limit: preparationPollingIntervalSeconds.');
  if (!Number.isFinite(limits.simulatedLearnersSpendCapUsd) || (limits.simulatedLearnersSpendCapUsd as number) <= 0) throw new Error('Invalid resource limit: simulatedLearnersSpendCapUsd.');
  for (const key of ['modelSilenceMs', 'modelFirstContentMs', 'modelTotalMs', 'repositorySilenceMs', 'repositoryMaxFiles', 'repositoryMaxTextBytes', 'repositoryMaxTransferBytes', 'tutorCorrections', 'tutorPartialSaveMs', 'workerConcurrency', 'contentTelemetryIntervalSeconds', 'qualityTelemetryIntervalSeconds', 'qualityMinimumLearners', 'qualityReadBatch', 'dataExportLinkDays', 'reviewerCalibrationMinimumCases', 'accountDeletionGraceDays', 'accountDeletionPasswordAttempts', 'providerSimulationMinutes']) {
    if (!Number.isSafeInteger(limits[key]) || (limits[key] as number) < 1) throw new Error(`Invalid resource limit: ${key}.`);
  }
  if (!Number.isSafeInteger(limits.roadmapRestarts) || (limits.roadmapRestarts as number) < 0 ||
      !Number.isSafeInteger(limits.workerInteractiveReserved) || (limits.workerInteractiveReserved as number) < 0 ||
      (limits.workerInteractiveReserved as number) >= (limits.workerConcurrency as number)) {
    throw new Error('Invalid resource limits.');
  }
  return limits as unknown as InstanceLimits;
}

/** The three limits of one provider invocation of `invokePiAi`, the same for every role on that runtime (the Tutor's agent loop has its own silence). */
export function modelCallLimits(limits: InstanceLimits = readLimits()): { silenceTimeoutMs: number; firstContentTimeoutMs: number; totalTimeoutMs: number } {
  return { silenceTimeoutMs: limits.modelSilenceMs, firstContentTimeoutMs: limits.modelFirstContentMs, totalTimeoutMs: limits.modelTotalMs };
}
