import { readFileSync } from 'node:fs';

export interface BuildInfo {
  repositoryUrl: string;
  commit: string;
  version: string;
}

export function readBuildInfo(environment: NodeJS.ProcessEnv = process.env): BuildInfo {
  const path = environment.MENTAT_BUILD_INFO_FILE || 'build-info.json';
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || !('repositoryUrl' in value) || typeof value.repositoryUrl !== 'string' ||
      !('commit' in value) || typeof value.commit !== 'string' || !('version' in value) || typeof value.version !== 'string') {
    throw new Error('Invalid build-info.json.');
  }
  return { repositoryUrl: environment.MENTAT_LEARN_REPOSITORY_URL?.trim() || value.repositoryUrl, commit: value.commit, version: value.version };
}
