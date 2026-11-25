import { TelemetryInformationVersion } from '../../contract/src/index';

/**
 * The version of the telemetry information text the processes run with. It changes with the text; only a test environment may
 * stand in a different text (the processes then read MENTAT_TEST_TELEMETRY_INFORMATION_VERSION), as it stands in the clock.
 */
export function telemetryInformationVersion(environment: NodeJS.ProcessEnv = process.env): string {
  const override = environment.MENTAT_TEST_MODE === '1' ? environment.MENTAT_TEST_TELEMETRY_INFORMATION_VERSION?.trim() : undefined;
  return override || TelemetryInformationVersion;
}

/** The destination declared to the learners, or null: without it nothing is sent and no consent is valid. */
export function telemetryDestination(environment: NodeJS.ProcessEnv = process.env): string | null {
  const destination = environment.MENTAT_TELEMETRY_DESTINATION?.trim() ?? '';
  if (!destination) return null;
  if (destination.length > 200 || /[\r\n]/.test(destination)) {
    throw new Error('MENTAT_TELEMETRY_DESTINATION must be a short, single-line public destination label.');
  }
  return destination;
}

export function deploymentMode(environment: NodeJS.ProcessEnv = process.env): 'self-hosted' | 'managed' {
  const mode = environment.MENTAT_DEPLOYMENT_MODE ?? 'self-hosted';
  if (mode !== 'self-hosted' && mode !== 'managed') throw new Error('MENTAT_DEPLOYMENT_MODE must be self-hosted or managed.');
  return mode;
}

export interface InternalGitHost {
  readonly host: string;
  readonly port: number;
}

/** MENTAT_GIT_INTERNAL_HOSTS: exact hosts, with an optional port, separated by commas. Throws on an invalid entry. */
export function internalGitHosts(environment: NodeJS.ProcessEnv = process.env): InternalGitHost[] {
  const configured = environment.MENTAT_GIT_INTERNAL_HOSTS?.split(',').map((value) => value.trim()).filter(Boolean) ?? [];
  return configured.map((value) => {
    const url = new URL(`https://${value}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid internal Git host.');
    return { host: url.host.toLowerCase(), port: Number(url.port || 443) };
  });
}

/**
 * The privacy of a repository source as its producer classifies it when the import is accepted: a local folder, a repository on
 * an internal host or one read with a token are private, with or without credentials. Nothing is deduced from a later check;
 * an unreadable host configuration counts as private.
 */
export function isPrivateRepositorySource(source: { readonly url: string; readonly private: boolean }, environment: NodeJS.ProcessEnv = process.env): boolean {
  if (source.private || source.url.startsWith('local:')) return true;
  try {
    const host = new URL(source.url).host.toLowerCase();
    return internalGitHosts(environment).some((internal) => internal.host === host);
  } catch {
    return true;
  }
}

/** The notice of a private source: the same for a local folder, an internal host and a repository read with a token. */
export const PRIVATE_SOURCE_CONTENT_NOTICE =
  'Fonte privata: i file e le conversazioni di questo progetto restano fuori dalla telemetria Contenuti e non vengono mai inviati.';
