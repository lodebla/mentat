import { readFileSync } from 'node:fs';

export interface BuildInfo {
  repositoryUrl: string;
  commit: string;
  version: string;
}

/** What «Impara Mentat» studies in this installation; `commit` is null for a build without one (local development, custom builds). */
export interface LearnMentatBuild {
  readonly repositoryUrl: string;
  readonly commit: string | null;
  readonly version: string;
  /** The tag the learner is offered when the build has no commit. */
  readonly proposedRef: string | null;
}

/** The build metadata file is missing or unusable: a fatal configuration error, distinct from a build that has no commit. */
export class BuildInfoError extends Error {}

export function readBuildInfo(environment: NodeJS.ProcessEnv = process.env): BuildInfo {
  const path = environment.MENTAT_BUILD_INFO_FILE || 'build-info.json';
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new BuildInfoError(`Build metadata ${path} is missing or unreadable (${error instanceof Error ? error.message : 'unknown error'}).`);
  }
  if (!value || typeof value !== 'object' || !('repositoryUrl' in value) || typeof value.repositoryUrl !== 'string' ||
      !('commit' in value) || typeof value.commit !== 'string' || !('version' in value) || typeof value.version !== 'string') {
    throw new BuildInfoError('Invalid build-info.json.');
  }
  return { repositoryUrl: environment.MENTAT_LEARN_REPOSITORY_URL?.trim() || value.repositoryUrl, commit: value.commit, version: value.version };
}

/** An empty commit and the `unknown` of an image built without `MENTAT_SOURCE_COMMIT` both mean «no commit». */
export function learnMentatBuild(build: BuildInfo): LearnMentatBuild {
  const commit = build.commit.trim();
  const hasCommit = commit !== '' && commit !== 'unknown';
  if (hasCommit && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    throw new BuildInfoError('The build commit is neither a full commit id nor empty.');
  }
  const version = build.version.trim();
  return {
    repositoryUrl: build.repositoryUrl,
    commit: hasCommit ? commit : null,
    version,
    proposedRef: !hasCommit && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ? `v${version}` : null,
  };
}
