import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export interface Capability {
  available: boolean;
  reason: string | null;
}

export function gitCapability(): Capability {
  const git = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 3000 });
  const match = git.status === 0 ? /git version (\d+)\.(\d+)/.exec(git.stdout) : null;
  const gitSupported = !!match && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 19));
  return gitSupported ? { available: true, reason: null } : { available: false, reason: 'Git 2.19 o successivo è necessario per download superficiali con filtro.' };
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
  const child = spawnSync(process.execPath, ['--max-old-space-size=256', '--disallow-code-generation-from-strings', '--import', 'tsx', artifactChildPath()], { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' });
  return child.status === 0 ? { available: true, reason: null } : { available: false, reason: `Controllo isolato degli artefatti non disponibile: ${child.error?.message ?? `uscita ${child.status ?? child.signal}`}.` };
}

export function instanceCapabilities(environment: NodeJS.ProcessEnv = process.env): Record<string, Capability> {
  const email = !!environment.MENTAT_SMTP_URL?.trim() && !!environment.MENTAT_SMTP_FROM?.trim();
  return {
    email: email ? { available: true, reason: null } : { available: false, reason: 'SMTP non configurato.' },
    localRepositories: environment.MENTAT_REPOSITORY_ROOT && environment.MENTAT_DEPLOYMENT_MODE !== 'managed'
      ? { available: true, reason: null }
      : { available: false, reason: 'Radice dei repository locali non configurata.' },
    gitRepositories: gitCapability(),
    staticArtifacts: artifactControlCapability(),
  };
}
