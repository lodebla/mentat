import { readFileSync } from 'node:fs';

export interface InstanceLimits {
  modelSilenceMs: number;
  repositorySilenceMs: number;
  repositoryMaxFiles: number;
  repositoryMaxTextBytes: number;
  repositoryMaxTransferBytes: number;
  roadmapRestarts: number;
  tutorCorrections: number;
  tutorPartialSaveMs: number;
  workerConcurrency: number;
  workerInteractiveReserved: number;
}

export function readLimits(path: string | URL = process.env.MENTAT_LIMITS_FILE || new URL('../../../config/limits.json', import.meta.url)): InstanceLimits {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object') throw new Error('Invalid resource limits.');
  const limits = value as Record<string, unknown>;
  limits.repositoryMaxTransferBytes ??= 1_000_000_000;
  limits.tutorCorrections ??= 3;
  limits.tutorPartialSaveMs ??= 1000;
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
