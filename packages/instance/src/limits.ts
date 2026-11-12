import { readFileSync } from 'node:fs';

export interface InstanceLimits {
  modelSilenceMs: number;
  repositorySilenceMs: number;
  repositoryMaxFiles: number;
  repositoryMaxTextBytes: number;
  roadmapRestarts: number;
  workerConcurrency: number;
  workerInteractiveReserved: number;
}

export function readLimits(path = process.env.MENTAT_LIMITS_FILE || 'config/limits.json'): InstanceLimits {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object') throw new Error('Invalid resource limits.');
  const limits = value as Record<string, unknown>;
  for (const key of ['modelSilenceMs', 'repositorySilenceMs', 'repositoryMaxFiles', 'repositoryMaxTextBytes', 'workerConcurrency']) {
    if (!Number.isSafeInteger(limits[key]) || (limits[key] as number) < 1) throw new Error(`Invalid resource limit: ${key}.`);
  }
  if (!Number.isSafeInteger(limits.roadmapRestarts) || (limits.roadmapRestarts as number) < 0 ||
      !Number.isSafeInteger(limits.workerInteractiveReserved) || (limits.workerInteractiveReserved as number) < 0 ||
      (limits.workerInteractiveReserved as number) >= (limits.workerConcurrency as number)) {
    throw new Error('Invalid resource limits.');
  }
  return limits as unknown as InstanceLimits;
}
