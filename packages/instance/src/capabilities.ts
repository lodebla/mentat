import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface Capability {
  available: boolean;
  reason: string | null;
}

const PROBE_TIMEOUT_MILLISECONDS = 3000;
const ARTIFACT_CHILD_ARGUMENTS = ['--max-old-space-size=256', '--disallow-code-generation-from-strings', '--import', 'tsx'];

/** Git 2.31 is the first to read `GIT_CONFIG_COUNT`: imports pass their security settings and the bridge's secret that way. */
function gitOutcome(status: number | null, stdout: string): Capability {
  const match = status === 0 ? /git version (\d+)\.(\d+)/.exec(stdout) : null;
  const gitSupported = !!match && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 31));
  return gitSupported ? { available: true, reason: null } : { available: false, reason: 'Git 2.31 o successivo è necessario per importare repository in sicurezza.' };
}

function artifactOutcome(status: number | null, signal: NodeJS.Signals | null, error: Error | undefined): Capability {
  return status === 0 ? { available: true, reason: null } : { available: false, reason: `Controllo isolato degli artefatti non disponibile: ${error?.message ?? `uscita ${status ?? signal}`}.` };
}

export function gitCapability(): Capability {
  const git = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MILLISECONDS });
  return gitOutcome(git.status, git.stdout);
}

/**
 * The entry point of the isolated artifact check. In test mode `MENTAT_TEST_ARTIFACT_CHECKER=unavailable` points it at a file that
 * does not exist, as a broken installation would: the check process then never starts (T24).
 */
export function artifactChildPath(environment: NodeJS.ProcessEnv = process.env): string {
  const unavailable = environment.MENTAT_TEST_MODE === '1' && environment.MENTAT_TEST_ARTIFACT_CHECKER === 'unavailable';
  return fileURLToPath(new URL(unavailable ? '../../../apps/worker/src/artifact-child-unavailable.mjs' : '../../../apps/worker/src/artifact-child.mjs', import.meta.url));
}

export function artifactControlCapability(): Capability {
  const child = spawnSync(process.execPath, [...ARTIFACT_CHILD_ARGUMENTS, artifactChildPath()], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MILLISECONDS, killSignal: 'SIGKILL' });
  return artifactOutcome(child.status, child.signal, child.error);
}

function configuredCapabilities(environment: NodeJS.ProcessEnv): Record<'email' | 'localRepositories', Capability> {
  const email = !!environment.MENTAT_SMTP_URL?.trim() && !!environment.MENTAT_SMTP_FROM?.trim();
  return {
    email: email ? { available: true, reason: null } : { available: false, reason: 'SMTP non configurato.' },
    localRepositories: environment.MENTAT_REPOSITORY_ROOT && environment.MENTAT_DEPLOYMENT_MODE !== 'managed'
      ? { available: true, reason: null }
      : { available: false, reason: 'Radice dei repository locali non configurata.' },
  };
}

export function instanceCapabilities(environment: NodeJS.ProcessEnv = process.env): Record<string, Capability> {
  return { ...configuredCapabilities(environment), gitRepositories: gitCapability(), staticArtifacts: artifactControlCapability() };
}

/** Runs a probe without blocking the event loop: exit status, signal, standard output, start error. */
function probe(command: string, args: readonly string[]): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; error: Error | undefined }> {
  const { promise, resolve } = Promise.withResolvers<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; error: Error | undefined }>();
  let stdout = '';
  let error: Error | undefined;
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MILLISECONDS, killSignal: 'SIGKILL' });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  // A process that cannot start may not emit `close`: its error settles the probe (a later `close` is ignored).
  child.on('error', (startError) => { error = startError; resolve({ status: null, signal: null, stdout, error }); });
  child.on('close', (status, signal) => resolve({ status, signal, stdout, error }));
  return promise;
}

/**
 * F25: the same capabilities as `instanceCapabilities`, probed with asynchronous child processes: the web app reads them once at start,
 * never synchronously inside a request.
 */
export async function probeInstanceCapabilities(environment: NodeJS.ProcessEnv = process.env): Promise<Record<string, Capability>> {
  const [git, artifacts] = await Promise.all([
    probe('git', ['--version']),
    probe(process.execPath, [...ARTIFACT_CHILD_ARGUMENTS, artifactChildPath(environment)]),
  ]);
  return {
    ...configuredCapabilities(environment),
    gitRepositories: gitOutcome(git.status, git.stdout),
    staticArtifacts: artifactOutcome(artifacts.status, artifacts.signal, artifacts.error),
  };
}
