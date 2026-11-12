export type DeploymentMode = 'self-hosted' | 'managed';

export interface AuthConfiguration {
  readonly deploymentMode: DeploymentMode;
  readonly emailEnabled: boolean;
  readonly usernameLoginEnabled: boolean;
  readonly publicUrl: string | null;
  readonly smtpUrl: string | null;
  readonly smtpFrom: string | null;
}

export interface PublicAuthConfiguration {
  readonly deploymentMode: DeploymentMode;
  readonly emailEnabled: boolean;
  readonly usernameLoginEnabled: boolean;
  readonly registrationOpen: boolean;
}

export function authConfiguration(environment: NodeJS.ProcessEnv = process.env): AuthConfiguration {
  const mode = environment.MENTAT_DEPLOYMENT_MODE ?? 'self-hosted';
  if (mode !== 'self-hosted' && mode !== 'managed') {
    throw new Error('MENTAT_DEPLOYMENT_MODE must be self-hosted or managed.');
  }

  const smtpUrl = environment.MENTAT_SMTP_URL?.trim() || null;
  const smtpFrom = environment.MENTAT_SMTP_FROM?.trim() || null;
  if (Boolean(smtpUrl) !== Boolean(smtpFrom)) {
    throw new Error('Configure both MENTAT_SMTP_URL and MENTAT_SMTP_FROM.');
  }
  if (mode === 'managed' && !smtpUrl) {
    throw new Error('Managed deployment requires SMTP configuration.');
  }

  let publicUrl: string | null = null;
  if (smtpUrl) {
    const smtp = new URL(smtpUrl);
    if (smtp.protocol !== 'smtp:' && smtp.protocol !== 'smtps:') {
      throw new Error('MENTAT_SMTP_URL must use smtp:// or smtps://.');
    }
    if (!smtpFrom || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtpFrom)) {
      throw new Error('MENTAT_SMTP_FROM must be a valid email address.');
    }

    const publicAddress = environment.MENTAT_PUBLIC_URL?.trim();
    if (!publicAddress) {
      throw new Error('MENTAT_PUBLIC_URL is required when SMTP is configured.');
    }
    const parsedAddress = new URL(publicAddress);
    if ((parsedAddress.protocol !== 'https:' && parsedAddress.protocol !== 'http:') || parsedAddress.username || parsedAddress.password || parsedAddress.search || parsedAddress.hash) {
      throw new Error('MENTAT_PUBLIC_URL must be an HTTP(S) origin with an optional path.');
    }
    publicUrl = parsedAddress.toString().replace(/\/$/, '');
  }

  return {
    deploymentMode: mode,
    emailEnabled: smtpUrl !== null,
    usernameLoginEnabled: mode === 'self-hosted' && ['true', '1'].includes(environment.MENTAT_ALLOW_USERNAMES?.toLowerCase() ?? ''),
    publicUrl,
    smtpUrl,
    smtpFrom,
  };
}

export function publicAuthConfiguration(configuration = authConfiguration()): PublicAuthConfiguration {
  return {
    deploymentMode: configuration.deploymentMode,
    emailEnabled: configuration.emailEnabled,
    usernameLoginEnabled: configuration.usernameLoginEnabled,
    registrationOpen: configuration.deploymentMode === 'managed',
  };
}
