import { readFileSync } from 'node:fs';
import { DEFAULT_CHART_LIMITS, type ChartLimits } from '../../artifacts/src/chart-rules';

export interface InstanceLimits {
  modelSilenceMs: number;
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
  /** Entries of the conversation log a snapshot (or an event) carries; older ones are read page by page with a cursor. */
  conversationPageEntries: number;
  /** The Tutor's history tools: results per call (default and ceiling), characters of a search excerpt and entries per read. */
  history: { listSessionsDefault: number; listSessionsMax: number; searchDefault: number; searchMax: number; excerptCharacters: number; readDefault: number; readMax: number };
  workerConcurrency: number;
  workerInteractiveReserved: number;
  diagram: { maxCharacters: number; maxNodes: number; maxEdges: number; maxLabelCharacters: number; maxMessages: number };
  chart: ChartLimits;
  chartMaxCalculatedRows: number;
  /** Text attachments, separate from the repository limits. */
  attachments: { maxFileBytes: number; maxFilesPerMessage: number; maxActiveProjectBytes: number };
}

export function readLimits(path: string | URL = process.env.MENTAT_LIMITS_FILE || new URL('../../../config/limits.json', import.meta.url)): InstanceLimits {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object') throw new Error('Invalid resource limits.');
  const limits = value as Record<string, unknown>;
  limits.repositoryMaxTransferBytes ??= 1_000_000_000;
  limits.tutorCorrections ??= 3;
  limits.tutorPartialSaveMs ??= 1000;
  limits.compactionThresholdEntries ??= 60;
  limits.rephraseWindowDays ??= 30;
  limits.conversationPageEntries ??= 50;
  limits.history = { listSessionsDefault: 10, listSessionsMax: 50, searchDefault: 10, searchMax: 50, excerptCharacters: 300, readDefault: 20, readMax: 100, ...(limits.history && typeof limits.history === 'object' ? limits.history : {}) };
  if (Object.values(limits.history as object).some((value) => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid history limits.');
  const history = limits.history as InstanceLimits['history'];
  if (history.listSessionsDefault > history.listSessionsMax || history.searchDefault > history.searchMax || history.readDefault > history.readMax) throw new Error('Invalid history limits: a default exceeds its ceiling.');
  if (!Number.isSafeInteger(limits.conversationPageEntries) || (limits.conversationPageEntries as number) < 1) throw new Error('Invalid resource limit: conversationPageEntries.');
  limits.diagram ??= { maxCharacters: 5000, maxNodes: 40, maxEdges: 60, maxLabelCharacters: 80, maxMessages: 30 };
  if (!limits.diagram || typeof limits.diagram !== 'object' || Object.values(limits.diagram).some((value) => !Number.isSafeInteger(value) || (value as number) < 1)) throw new Error('Invalid diagram limits.');
  limits.chart = { ...DEFAULT_CHART_LIMITS, ...(limits.chart && typeof limits.chart === 'object' ? limits.chart : {}) };
  limits.chartMaxCalculatedRows ??= 50_000;
  if (Object.values(limits.chart as object).some((value) => !Number.isFinite(value) || value <= 0) || !Number.isSafeInteger(limits.chartMaxCalculatedRows) || (limits.chartMaxCalculatedRows as number) < 1) throw new Error('Invalid chart limits.');
  limits.attachments = { maxFileBytes: 1_000_000, maxFilesPerMessage: 10, maxActiveProjectBytes: 20_000_000, ...(limits.attachments && typeof limits.attachments === 'object' ? limits.attachments : {}) };
  if (Object.values(limits.attachments as object).some((value) => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid attachment limits.');
  if (!Number.isSafeInteger(limits.compactionThresholdEntries) || (limits.compactionThresholdEntries as number) < 2) throw new Error('Invalid resource limit: compactionThresholdEntries.');
  if (!Number.isSafeInteger(limits.rephraseWindowDays) || (limits.rephraseWindowDays as number) < 1) throw new Error('Invalid resource limit: rephraseWindowDays.');
  for (const key of ['modelSilenceMs', 'repositorySilenceMs', 'repositoryMaxFiles', 'repositoryMaxTextBytes', 'repositoryMaxTransferBytes', 'tutorCorrections', 'tutorPartialSaveMs', 'workerConcurrency']) {
    if (!Number.isSafeInteger(limits[key]) || (limits[key] as number) < 1) throw new Error(`Invalid resource limit: ${key}.`);
  }
  if (!Number.isSafeInteger(limits.roadmapRestarts) || (limits.roadmapRestarts as number) < 0 ||
      !Number.isSafeInteger(limits.workerInteractiveReserved) || (limits.workerInteractiveReserved as number) < 0 ||
      (limits.workerInteractiveReserved as number) >= (limits.workerConcurrency as number)) {
    throw new Error('Invalid resource limits.');
  }
  return limits as unknown as InstanceLimits;
}
