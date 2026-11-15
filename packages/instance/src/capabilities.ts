import { spawnSync } from 'node:child_process';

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

export function instanceCapabilities(environment: NodeJS.ProcessEnv = process.env): Record<string, Capability> {
  const email = !!environment.MENTAT_SMTP_URL?.trim() && !!environment.MENTAT_SMTP_FROM?.trim();
  return {
    email: email ? { available: true, reason: null } : { available: false, reason: 'SMTP non configurato.' },
    localRepositories: environment.MENTAT_REPOSITORY_ROOT && environment.MENTAT_DEPLOYMENT_MODE !== 'managed'
      ? { available: true, reason: null }
      : { available: false, reason: 'Radice dei repository locali non configurata.' },
    gitRepositories: gitCapability(),
  };
}
